// SPDX-License-Identifier: BSD-2-Clause

package benchkit

import (
	"bufio"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"runtime"
	"slices"
	"time"
)

type VerifyResult struct {
	OK             bool
	Digest         uint64
	Aux            map[string]float64
	PeakExtraBytes *uint64
	Error          string
}

type Kernel interface {
	Restore(batch int)
	RunBatch(batch int)
	Verify(batch int) VerifyResult
}

type CaseDef struct {
	ID        string
	Operation string
	Axes      map[string]string
	WorkUnits uint64
	Unit      string
	Columns   []string
	Prepare   func(column string, seed uint64) (Kernel, error)
}

func Fnv1a64(data []byte) uint64 {
	var h uint64 = 0xcbf29ce484222325
	for _, b := range data {
		h ^= uint64(b)
		h *= 0x100000001b3
	}
	return h
}

func RunCLI(cases []CaseDef, flags string) int {
	if slices.Contains(os.Args[1:], "--worker") {
		return serveIPC(cases, flags)
	}
	for _, c := range cases {
		for _, col := range c.Columns {
			k, err := c.Prepare(col, 1)
			if err != nil {
				fmt.Fprintf(os.Stderr, "[FAIL] %s: %v\n", c.ID, err)
				return 1
			}
			k.Restore(1)
			t0 := time.Now()
			k.RunBatch(1)
			ns := max(int64(1), time.Since(t0).Nanoseconds())
			vr := k.Verify(1)
			if !vr.OK {
				fmt.Fprintf(os.Stderr, "[FAIL] %s (%s): %s\n", c.ID, col, vr.Error)
				return 1
			}
			fmt.Printf("[OK] %s [%s] %d ns digest=%016x\n", c.ID, col, ns, vr.Digest)
		}
	}
	return 0
}

func serveIPC(cases []CaseDef, flags string) int {
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 1<<20), 16<<20)
	enc := json.NewEncoder(os.Stdout)

	byID := map[string]CaseDef{}
	for _, c := range cases {
		if c.Unit == "" {
			c.Unit = "ops"
		}
		byID[c.ID] = c
	}

	var prepared Kernel
	var preparedCase CaseDef

	fail := func(msg string) int {
		_ = enc.Encode(map[string]string{"error": msg})
		return 1
	}

	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		var req struct {
			Action string  `json:"action"`
			CaseID string  `json:"case_id"`
			Column string  `json:"column"`
			Seed   *uint64 `json:"seed"`
			Batch  *int    `json:"batch"`
		}
		if err := json.Unmarshal(line, &req); err != nil {
			return fail(err.Error())
		}
		var reply any
		switch req.Action {
		case "info":
			reply = map[string]string{
				"language": "go",
				"compiler": runtime.Version(),
				"flags":    flags,
				"isa":      runtime.GOARCH,
			}
		case "list":
			out := make([]map[string]any, 0, len(cases))
			for _, c := range cases {
				unit := c.Unit
				if unit == "" {
					unit = "ops"
				}
				axes := c.Axes
				if axes == nil {
					axes = map[string]string{}
				}
				out = append(out, map[string]any{
					"id":         c.ID,
					"operation":  c.Operation,
					"axes":       axes,
					"work_units": c.WorkUnits,
					"unit":       unit,
					"columns":    c.Columns,
				})
			}
			reply = map[string]any{"cases": out}
		case "prepare":
			c, ok := byID[req.CaseID]
			if !ok {
				return fail("unknown case_id: " + req.CaseID)
			}
			if !slices.Contains(c.Columns, req.Column) {
				return fail("unsupported column: " + req.Column)
			}
			seed := uint64(1)
			if req.Seed != nil {
				if *req.Seed == 0 {
					return fail("seed must be >= 1")
				}
				seed = *req.Seed
			}
			k, err := c.Prepare(req.Column, seed)
			if err != nil {
				return fail(err.Error())
			}
			prepared = k
			preparedCase = c
			reply = map[string]any{
				"id":         c.ID,
				"work_units": c.WorkUnits,
				"ready":      true,
			}
		case "batch":
			if prepared == nil {
				return fail("batch called before prepare")
			}
			if req.CaseID != preparedCase.ID {
				return fail("batch case_id does not match prepared case")
			}
			if req.Batch == nil || *req.Batch < 1 {
				return fail("batch must be >= 1")
			}
			batch := *req.Batch
			prepared.Restore(batch)
			t0 := time.Now()
			prepared.RunBatch(batch)
			elapsed := uint64(max(int64(1), time.Since(t0).Nanoseconds()))
			vr := prepared.Verify(batch)
			if !vr.OK {
				return fail("verification failed: " + vr.Error)
			}
			aux := vr.Aux
			if aux == nil {
				aux = map[string]float64{}
			}
			for k, v := range aux {
				if math.IsNaN(v) || math.IsInf(v, 0) {
					return fail("non-finite aux metric: " + k)
				}
			}
			resMap := map[string]any{
				"elapsed_ns":          elapsed,
				"batch":               batch,
				"work_units_per_call": preparedCase.WorkUnits,
				"digest":              fmt.Sprintf("%016x", vr.Digest),
				"verified":            true,
				"aux":                 aux,
			}
			if vr.PeakExtraBytes != nil {
				resMap["resources"] = map[string]any{"peak_extra_bytes": *vr.PeakExtraBytes}
			}
			reply = resMap
		default:
			return fail("unknown action: " + req.Action)
		}
		if err := enc.Encode(reply); err != nil {
			return fail(err.Error())
		}
	}
	return 0
}
