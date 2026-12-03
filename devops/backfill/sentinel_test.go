package main

import (
	"math"
	"reflect"
	"strings"
	"testing"
)

func strp(s string) *string { return &s }

// --- The keyspace ---

// A seam between slices that skips or repeats a row is the failure that matters:
// a skipped row is never counted by the gate and never gets a sentinel.
func TestSlicesTileTheWholeInt64Keyspace(t *testing.T) {
	for _, n := range []int{2, 4, 16, 1024} {
		first := SliceAt(0, n)
		if first.Lo != math.MinInt64 {
			t.Errorf("n=%d: slice 0 starts at %d, want MinInt64", n, first.Lo)
		}
		for i := 0; i < n-1; i++ {
			s, next := SliceAt(i, n), SliceAt(i+1, n)
			if s.Last {
				t.Fatalf("n=%d: slice %d is marked last", n, i)
			}
			if s.Hi != next.Lo {
				t.Fatalf("n=%d: slice %d ends at %d but slice %d starts at %d", n, i, s.Hi, i+1, next.Lo)
			}
			if s.Hi <= s.Lo {
				t.Fatalf("n=%d: slice %d is empty or inverted: %s", n, i, s)
			}
		}
		last := SliceAt(n-1, n)
		if !last.Last {
			t.Errorf("n=%d: the final slice is not unbounded above", n)
		}
		if width := uint64(last.Lo) - uint64(SliceAt(n-2, n).Lo); uint64(last.Lo)+width-1 != uint64(math.MaxInt64) {
			t.Errorf("n=%d: the final slice does not end at MaxInt64", n)
		}
	}
}

func TestSliceIndexOfInvertsSliceAt(t *testing.T) {
	for _, n := range []int{2, 1024} {
		for _, i := range []int{0, 1, n / 2, n - 1} {
			got, err := SliceIndexOf(SliceAt(i, n).Lo, n)
			if err != nil || got != i {
				t.Errorf("n=%d i=%d: got %d, %v", n, i, got, err)
			}
		}
	}
	if _, err := SliceIndexOf(SliceAt(3, 1024).Lo+1, 1024); err == nil {
		t.Error("a position between boundaries must be refused, not rounded")
	}
}

func TestValidateSliceCount(t *testing.T) {
	for _, n := range []int{2, 64, 1024, 1 << 20} {
		if err := ValidateSliceCount(n); err != nil {
			t.Errorf("%d refused: %v", n, err)
		}
	}
	for _, n := range []int{-1, 0, 1, 3, 1000, 1 << 21} {
		if err := ValidateSliceCount(n); err == nil {
			t.Errorf("%d accepted", n)
		}
	}
}

// --as-of is interpolated into SQL, so anything that is not a plain negative
// interval has to be stopped here.
func TestValidateAsOf(t *testing.T) {
	for _, ok := range []string{"", "-30s", "-500ms", "-2m"} {
		if err := ValidateAsOf(ok); err != nil {
			t.Errorf("%q refused: %v", ok, err)
		}
	}
	for _, bad := range []string{"30s", "now()", "-30s'; DROP TABLE x; --", "-1h", "follower_read_timestamp()"} {
		if err := ValidateAsOf(bad); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
}

// --- Reading ---

func TestSliceReadQueryIsAHistoricalPrimaryKeyRangeOverNULLRows(t *testing.T) {
	s := SliceAt(5, 1024)
	q, args := SliceReadQuery("ACCT", "PLAT", s, "-30s")

	for _, want := range []string{
		"chatroach.messages@primary AS OF SYSTEM TIME '-30s'",
		"hsh >= $1 AND hsh < $2",
		"account_id IS NULL",
		"(ACCT), (PLAT)",
	} {
		if !strings.Contains(q, want) {
			t.Errorf("query lacks %q:\n%s", want, q)
		}
	}
	if !reflect.DeepEqual(args, []interface{}{s.Lo, s.Hi}) {
		t.Errorf("args = %v", args)
	}
	if strings.Contains(q, "UPDATE") || strings.Contains(q, "FOR UPDATE") {
		t.Error("the read must take no locks")
	}
}

func TestSliceReadQueryLeavesTheLastSliceUnboundedAbove(t *testing.T) {
	q, args := SliceReadQuery("A", "P", SliceAt(1023, 1024), "")
	if strings.Contains(q, "hsh < $2") || len(args) != 1 {
		t.Errorf("the last slice must have no upper bound:\n%s %v", q, args)
	}
	if strings.Contains(q, "AS OF SYSTEM TIME") {
		t.Error("an empty --as-of must read current data")
	}
}

// The source and type are extracted only under json_valid, so a malformed row
// cannot raise 22P02 and kill the slice.
func TestSliceReadQueryGuardsEveryJSONCast(t *testing.T) {
	q, _ := SliceReadQuery("A", "P", SliceAt(0, 2), "")
	for _, line := range strings.Split(q, "\n") {
		if strings.Contains(line, "::JSONB") && !strings.Contains(line, "CASE WHEN json_valid(content) THEN") {
			t.Errorf("an unguarded ::JSONB cast: %s", line)
		}
	}
}

// --- Deciding ---

func TestClassifyAndDecide(t *testing.T) {
	cases := []struct {
		name     string
		row      NullRow
		class    Class
		account  string
		platform string
	}{
		{"derivable", NullRow{Account: strp("ACC"), Platform: strp("messenger"), ValidJSON: true}, ClassDerived, "ACC", "messenger"},
		{"derivable, no platform", NullRow{Account: strp("ACC"), ValidJSON: true}, ClassDerived, "ACC", ""},
		{"no account", NullRow{ValidJSON: true, Source: "synthetic"}, ClassNoAccount, "", ""},
		{"no account, platform known", NullRow{ValidJSON: true, Platform: strp("whatsapp")}, ClassNoAccount, "", "whatsapp"},
		{"not json", NullRow{ValidJSON: false}, ClassBadJSON, "", ""},
	}
	for _, c := range cases {
		if got := Classify(c.row); got != c.class {
			t.Errorf("%s: class %s, want %s", c.name, got, c.class)
		}
		w := Decide(c.row)
		if w.Account != c.account || w.Platform != c.platform {
			t.Errorf("%s: wrote (%q, %q), want (%q, %q)", c.name, w.Account, w.Platform, c.account, c.platform)
		}
	}
}

func TestLabel(t *testing.T) {
	cases := map[string]NullRow{
		"synthetic:linksniffer:click": {ValidJSON: true, Source: "synthetic", EventType: "linksniffer:click"},
		"message_worker":              {ValidJSON: true, Source: "message_worker"},
		"<no-source>":                 {ValidJSON: true},
		"<invalid-json>":              {ValidJSON: false, Source: "ignored"},
	}
	for want, r := range cases {
		if got := Label(r); got != want {
			t.Errorf("Label = %q, want %q", got, want)
		}
	}
}

func TestPlanSliceCountsEveryClassAndWritesEveryRow(t *testing.T) {
	rows := []NullRow{
		{Hsh: 1, UserID: "a", Account: strp("ACC"), ValidJSON: true, Source: "messenger"},
		{Hsh: 2, UserID: "b", ValidJSON: true, Source: "synthetic", EventType: "linksniffer:click"},
		{Hsh: 3, UserID: "c", ValidJSON: true, Source: "synthetic", EventType: "linksniffer:click"},
		{Hsh: 4, UserID: "d", ValidJSON: false},
	}
	p := PlanSlice(rows)

	want := Tally{NullFound: 4, Derived: 1, NoAccount: 2, BadJSON: 1, Labels: map[string]int64{
		"messenger": 1, "synthetic:linksniffer:click": 2, "<invalid-json>": 1,
	}}
	if !reflect.DeepEqual(p.Tally, want) {
		t.Errorf("tally = %+v\nwant   %+v", p.Tally, want)
	}
	if p.Tally.Sentinel() != 3 {
		t.Errorf("sentinel = %d, want 3", p.Tally.Sentinel())
	}
	if len(p.Writes) != 4 {
		t.Errorf("%d writes for 4 rows", len(p.Writes))
	}
	if len(p.Derived) != 1 || p.Derived[0].Account != "ACC" {
		t.Errorf("derived = %+v", p.Derived)
	}
}

func TestPlanSliceOfNothing(t *testing.T) {
	p := PlanSlice(nil)
	if p.Tally.NullFound != 0 || len(p.Writes) != 0 {
		t.Errorf("%+v", p)
	}
}

func TestTallyPlusDoesNotAliasItsInputs(t *testing.T) {
	a := Tally{NullFound: 1, Labels: map[string]int64{"x": 1}}
	b := Tally{NullFound: 2, Written: 2, Labels: map[string]int64{"x": 2, "y": 1}}
	sum := a.Plus(b)
	if sum.NullFound != 3 || sum.Written != 2 || sum.Labels["x"] != 3 || sum.Labels["y"] != 1 {
		t.Errorf("sum = %+v", sum)
	}
	if a.Labels["x"] != 1 || len(a.Labels) != 1 {
		t.Errorf("Plus mutated its receiver: %+v", a)
	}
}

func TestChunk(t *testing.T) {
	ws := make([]Write, 250)
	for i := range ws {
		ws[i].Hsh = int64(i)
	}
	cs := Chunk(ws, 100)
	if len(cs) != 3 || len(cs[0]) != 100 || len(cs[2]) != 50 || cs[2][49].Hsh != 249 {
		t.Errorf("chunks: %d", len(cs))
	}
	if len(Chunk(nil, 100)) != 0 {
		t.Error("no writes must make no statements")
	}
	if len(Chunk(ws[:100], 100)) != 1 {
		t.Error("an exact multiple must not add an empty chunk")
	}
}

// --- Writing ---

func TestSentinelUpdateQueryReChecksNULLAndNeverOverwritesPlatform(t *testing.T) {
	q, args := SentinelUpdateQuery([]Write{
		{Hsh: -5, UserID: "u'1", Account: "", Platform: ""},
		{Hsh: 7, UserID: "u2", Account: "ACC", Platform: "messenger"},
	})
	for _, want := range []string{
		"m.account_id IS NULL",
		"platform = coalesce(m.platform, nullif(v.plat, ''))",
		"m.hsh = v.hsh AND m.userid = v.userid",
	} {
		if !strings.Contains(q, want) {
			t.Errorf("update lacks %q:\n%s", want, q)
		}
	}
	if strings.Contains(q, "u'1") || strings.Contains(q, "ACC") {
		t.Error("values must be parameters, not SQL text")
	}
	want := []interface{}{[]int64{-5, 7}, []string{"u'1", "u2"}, []string{"", "ACC"}, []string{"", "messenger"}}
	if !reflect.DeepEqual(args, want) {
		t.Errorf("args = %v", args)
	}
}

// --- The durable cursor ---

func sampleProgress() SentinelProgress {
	return SentinelProgress{
		Found: true, NextSlice: 17, SlicesDone: 17, Slices: 1024, DryRun: true,
		Totals: Tally{NullFound: 900, Derived: 1, NoAccount: 898, BadJSON: 1, Labels: map[string]int64{
			"synthetic:linksniffer:click": 897, "<invalid-json>": 1, "synthetic:moviehouse:play": 1, "messenger": 1,
		}},
	}
}

// storedRowsFromSave plays SentinelSaveQuery's VALUES back as the rows the
// table would then hold.
func storedRowsFromSave(t *testing.T, q string, args []interface{}) []StoredRow {
	t.Helper()
	main := StoredRow{Key: args[0].(string), Batches: args[3].(int64), Count: args[4].(int64), Done: args[5].(bool)}
	if args[1] != nil {
		h := args[1].(int64)
		main.Hsh = &h
	}
	rows := []StoredRow{main}
	for i := 6; i < len(args); i += 3 {
		rows = append(rows, StoredRow{Key: args[i].(string), Count: args[i+1].(int64), Done: args[i+2].(bool)})
	}
	if got := strings.Count(q, "now())"); got != len(rows) {
		t.Fatalf("%d VALUES tuples for %d rows", got, len(rows))
	}
	return rows
}

func TestSentinelProgressRoundTripsThroughTheCursorTable(t *testing.T) {
	want := sampleProgress()
	q, args := SentinelSaveQuery("sentinel-x", want)
	if !strings.HasPrefix(q, "UPSERT INTO "+CursorTable) {
		t.Fatalf("not one UPSERT:\n%s", q)
	}

	got, err := ProgressFromRows("sentinel-x", storedRowsFromSave(t, q, args))
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("round trip\n got %+v\nwant %+v", got, want)
	}
}

func TestADoneProgressRoundTripsWithNoPosition(t *testing.T) {
	want := sampleProgress()
	want.Done, want.NextSlice, want.SlicesDone, want.DryRun = true, 1024, 1024, false
	q, args := SentinelSaveQuery("k", want)
	if args[1] != nil || args[2] != nil {
		t.Errorf("a finished run has no next position, got %v %v", args[1], args[2])
	}
	got, err := ProgressFromRows("k", storedRowsFromSave(t, q, args))
	if err != nil {
		t.Fatal(err)
	}
	if !got.Done || got.DryRun {
		t.Errorf("%+v", got)
	}
}

func TestSentinelLoadQueryReadsExactlyTheKeyAndItsCounters(t *testing.T) {
	q, args := SentinelLoadQuery("k")
	if !reflect.DeepEqual(args, []interface{}{"k", "k#", "k$"}) {
		t.Errorf("args = %v", args)
	}
	if !strings.Contains(q, "cursor_key = $1 OR (cursor_key >= $2 AND cursor_key < $3)") {
		t.Errorf("%s", q)
	}
	// "k$" is the tightest exclusive bound: every "k#..." sorts below it and
	// another key such as "k-2" sorts outside the range.
	for _, in := range []string{"k#", "k#null_found", "k#label:\xff"} {
		if !(in >= "k#" && in < "k$") {
			t.Errorf("%q falls outside the range", in)
		}
	}
	for _, out := range []string{"k", "k-2", "k$", "ka"} {
		if out >= "k#" && out < "k$" {
			t.Errorf("%q falls inside the range", out)
		}
	}
}

func TestANonSentinelKeyIsRefused(t *testing.T) {
	// What a --mode=backfill row looks like: the key alone, no counters.
	h := int64(42)
	_, err := ProgressFromRows("messages-account-backfill", []StoredRow{{Key: "messages-account-backfill", Hsh: &h, Batches: 5351, Count: 106931189, Done: true}})
	if err == nil {
		t.Error("a backfill-mode cursor must not be read as sentinel progress")
	}
}

func TestAnUnknownKeyIsAFreshStart(t *testing.T) {
	p, err := ProgressFromRows("k", nil)
	if err != nil || p.Found {
		t.Errorf("%+v %v", p, err)
	}
}

func TestCheckResumable(t *testing.T) {
	dry := sampleProgress()
	if err := CheckResumable("k", dry, true, 1024); err != nil {
		t.Errorf("same mode, same slices: %v", err)
	}
	// The dangerous direction: a live run on a dry run's key would skip every
	// slice the dry run counted.
	if err := CheckResumable("k", dry, false, 1024); err == nil {
		t.Error("a live run resumed a dry run's position")
	}
	live := dry
	live.DryRun = false
	if err := CheckResumable("k", live, true, 1024); err == nil {
		t.Error("a dry run resumed a live run's position")
	}
	if err := CheckResumable("k", dry, true, 64); err == nil {
		t.Error("a different slice count resumed")
	}
	if err := CheckResumable("k", SentinelProgress{}, false, 64); err != nil {
		t.Errorf("nothing stored must be a fresh start: %v", err)
	}
}

func TestSummaryLinesNameTheGateAndSortShapesLargestFirst(t *testing.T) {
	lines := strings.Join(SummaryLines(sampleProgress()), "\n")
	for _, want := range []string{"mode=dry-run", "null_found  900", "derived     1", "REMOVAL GATE", "sentinel    899"} {
		if !strings.Contains(lines, want) {
			t.Errorf("summary lacks %q:\n%s", want, lines)
		}
	}
	if strings.Index(lines, "linksniffer") > strings.Index(lines, "moviehouse") {
		t.Errorf("shapes not sorted by count:\n%s", lines)
	}
}
