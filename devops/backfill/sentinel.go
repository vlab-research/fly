package main

// --mode=sentinel: the functional core.
//
// Finds every chatroach.messages row whose account_id is still NULL, classifies
// it, and decides what to write: the derived account when the backfill rule can
// attribute the row, otherwise the sentinel ''. With --dry-run nothing is
// written, and the run is migration 26's REMOVAL GATE, sliced, exact and
// resumable.
//
// Every function in this file is pure. sentinel_runner.go is the shell.

import (
	"fmt"
	"math/bits"
	"regexp"
	"sort"
	"strings"
)

// SentinelAccount is what a row the rule cannot attribute receives. It is the
// convention chat_log.pageid already uses (migration 27), and it cannot be
// mistaken for a Meta graph id, which is always numeric.
const SentinelAccount = ""

// --- The keyspace ---

// Slice is one contiguous range of the primary key's leading column, hsh. hsh is
// fnv64a(content), so rows are spread uniformly over the signed int64 range and
// equal-width slices hold roughly equal numbers of rows.
type Slice struct {
	Index int
	Lo    int64
	Hi    int64
	// Last is the slice whose upper bound would be 2^63, which int64 cannot
	// hold. It is unbounded above instead.
	Last bool
}

func (s Slice) String() string {
	if s.Last {
		return fmt.Sprintf("[%d, end)", s.Lo)
	}
	return fmt.Sprintf("[%d, %d)", s.Lo, s.Hi)
}

// ValidateSliceCount accepts a power of two from 2 to 2^20. Equal-width slices
// must tile the 2^64 keyspace exactly, or rows at the seams are skipped.
func ValidateSliceCount(n int) error {
	if n < 2 || n > 1<<20 || n&(n-1) != 0 {
		return fmt.Errorf("--slices must be a power of two between 2 and %d, got %d", 1<<20, n)
	}
	return nil
}

func sliceWidth(n int) uint64 {
	return 1 << (64 - uint(bits.TrailingZeros(uint(n))))
}

// SliceAt returns slice i of n. The arithmetic is unsigned and wraps, which is
// what maps index 0 onto math.MinInt64.
func SliceAt(i, n int) Slice {
	w := sliceWidth(n)
	lo := int64(uint64(1)<<63 + uint64(i)*w)
	if i == n-1 {
		return Slice{Index: i, Lo: lo, Last: true}
	}
	return Slice{Index: i, Lo: lo, Hi: int64(uint64(lo) + w)}
}

// SliceIndexOf inverts SliceAt for a slice's lower bound. It is how a stored
// cursor position becomes a slice to resume at.
func SliceIndexOf(lo int64, n int) (int, error) {
	w := sliceWidth(n)
	off := uint64(lo) - uint64(1)<<63
	if off%w != 0 {
		return 0, fmt.Errorf("hsh %d is not a slice boundary for %d slices", lo, n)
	}
	return int(off / w), nil
}

// --- Reading ---

var asOfPattern = regexp.MustCompile(`^-[0-9]+(ms|s|m)$`)

// ValidateAsOf accepts a negative interval such as -30s. It is interpolated into
// the SQL, because AS OF SYSTEM TIME does not take a placeholder, so it must be
// checked before it gets there. Empty means a current read.
func ValidateAsOf(asOf string) error {
	if asOf == "" || asOfPattern.MatchString(asOf) {
		return nil
	}
	return fmt.Errorf("--as-of must look like -30s, -500ms or -2m, got %q", asOf)
}

// SliceReadQuery finds the NULL rows in one slice and evaluates the backfill
// rule on each, server-side. `content` never crosses the wire.
//
// @primary is forced. The predicate is a range on the primary key's first
// column; the only other index leads with userid, and a plan that chose it would
// be a full scan per slice.
//
// AS OF SYSTEM TIME makes this a lock-free historical read that cannot conflict
// with scribble's inserts. Staleness is harmless: the UPDATE re-checks
// `account_id IS NULL` at write time.
func SliceReadQuery(acctExpr, platExpr string, s Slice, asOf string) (string, []interface{}) {
	aost := ""
	if asOf != "" {
		aost = fmt.Sprintf(" AS OF SYSTEM TIME '%s'", asOf)
	}

	where := "hsh >= $1"
	args := []interface{}{s.Lo}
	if !s.Last {
		where += " AND hsh < $2"
		args = append(args, s.Hi)
	}

	q := fmt.Sprintf(`SELECT hsh, userid, (%s), (%s), json_valid(content),
       CASE WHEN json_valid(content) THEN coalesce(content::JSONB->>'source', '') ELSE '' END,
       CASE WHEN json_valid(content) THEN coalesce(content::JSONB->'event'->>'type', content::JSONB->>'type', '') ELSE '' END
  FROM chatroach.messages@primary%s
 WHERE %s AND account_id IS NULL`, acctExpr, platExpr, aost, where)
	return q, args
}

// NullRow is one row SliceReadQuery returned. Account and Platform are what the
// backfill rule derives; nil means the rule returned NULL.
type NullRow struct {
	Hsh       int64
	UserID    string
	Account   *string
	Platform  *string
	ValidJSON bool
	Source    string
	EventType string
}

// --- Deciding ---

type Class string

const (
	// ClassDerived: the backfill rule attributes this row. Any of these means the
	// backfill did not finish, and it is the REMOVAL GATE's numerator.
	ClassDerived Class = "derived"
	// ClassNoAccount: valid JSON that names no account anywhere.
	ClassNoAccount Class = "no_account"
	// ClassBadJSON: content that is not JSON at all.
	ClassBadJSON Class = "bad_json"
)

func Classify(r NullRow) Class {
	switch {
	case r.Account != nil:
		return ClassDerived
	case !r.ValidJSON:
		return ClassBadJSON
	default:
		return ClassNoAccount
	}
}

// Label is the row's shape, for the breakdown in the summary: source and event
// type, e.g. "synthetic:linksniffer:click".
func Label(r NullRow) string {
	if !r.ValidJSON {
		return "<invalid-json>"
	}
	src := r.Source
	if src == "" {
		src = "<no-source>"
	}
	if r.EventType == "" {
		return src
	}
	return src + ":" + r.EventType
}

// Write is one row's decided update. Platform "" means "derive none", and the
// UPDATE keeps whatever platform the row already has.
type Write struct {
	Hsh      int64
	UserID   string
	Account  string
	Platform string
}

// Decide applies the rule's answer when there is one and the sentinel when there
// is not. A derived row gets exactly what the backfill would have written.
func Decide(r NullRow) Write {
	w := Write{Hsh: r.Hsh, UserID: r.UserID, Account: SentinelAccount}
	if r.Account != nil {
		w.Account = *r.Account
	}
	if r.Platform != nil {
		w.Platform = *r.Platform
	}
	return w
}

// Tally is the counts for one slice or a whole run.
type Tally struct {
	NullFound int64
	Derived   int64
	NoAccount int64
	BadJSON   int64
	// Written is rows the UPDATEs changed. Always 0 in a dry run. Less than
	// NullFound in a live run means some rows were filled by someone else
	// between the read and the write.
	Written int64
	Labels  map[string]int64
}

// Sentinel is the number of rows that get ”.
func (t Tally) Sentinel() int64 { return t.NoAccount + t.BadJSON }

func (t Tally) Plus(o Tally) Tally {
	out := Tally{
		NullFound: t.NullFound + o.NullFound,
		Derived:   t.Derived + o.Derived,
		NoAccount: t.NoAccount + o.NoAccount,
		BadJSON:   t.BadJSON + o.BadJSON,
		Written:   t.Written + o.Written,
		Labels:    map[string]int64{},
	}
	for k, v := range t.Labels {
		out.Labels[k] += v
	}
	for k, v := range o.Labels {
		out.Labels[k] += v
	}
	return out
}

// SlicePlan is everything decided about one slice before any write happens.
type SlicePlan struct {
	Tally   Tally
	Writes  []Write
	Derived []Write
}

func PlanSlice(rows []NullRow) SlicePlan {
	p := SlicePlan{Tally: Tally{Labels: map[string]int64{}}}
	for _, r := range rows {
		p.Tally.NullFound++
		p.Tally.Labels[Label(r)]++

		w := Decide(r)
		p.Writes = append(p.Writes, w)

		switch Classify(r) {
		case ClassDerived:
			p.Tally.Derived++
			p.Derived = append(p.Derived, w)
		case ClassBadJSON:
			p.Tally.BadJSON++
		case ClassNoAccount:
			p.Tally.NoAccount++
		}
	}
	return p
}

// Chunk splits writes into UPDATEs of at most size rows, so no statement holds
// more than a handful of row locks.
func Chunk(ws []Write, size int) [][]Write {
	var out [][]Write
	for len(ws) > size {
		out = append(out, ws[:size])
		ws = ws[size:]
	}
	if len(ws) > 0 {
		out = append(out, ws)
	}
	return out
}

// --- Writing ---

// SentinelUpdateQuery is a batch of primary-key point updates.
//
// `AND m.account_id IS NULL` is what makes the write idempotent and safe against
// the stale read: a row filled since the read is left alone, so a re-run, a
// restart mid-slice, or a concurrent writer changes nothing that is already set.
// `platform` is only ever filled, never overwritten.
func SentinelUpdateQuery(ws []Write) (string, []interface{}) {
	hsh := make([]int64, len(ws))
	uid := make([]string, len(ws))
	acct := make([]string, len(ws))
	plat := make([]string, len(ws))
	for i, w := range ws {
		hsh[i], uid[i], acct[i], plat[i] = w.Hsh, w.UserID, w.Account, w.Platform
	}

	return `UPDATE chatroach.messages AS m
   SET account_id = v.acct,
       platform = coalesce(m.platform, nullif(v.plat, ''))
  FROM unnest($1::INT8[], $2::STRING[], $3::STRING[], $4::STRING[]) AS v(hsh, userid, acct, plat)
 WHERE m.hsh = v.hsh AND m.userid = v.userid AND m.account_id IS NULL`,
		[]interface{}{hsh, uid, acct, plat}
}

// --- The durable cursor ---
//
// Stored in chatroach.backfill_cursor (migration 31) with no schema change. The
// key's own row holds the position: hsh is the lower bound of the next slice to
// do, which is an honest primary-key cursor, since every row below (hsh, '') is
// done. Each count is a row of its own under "<key>#<name>", in rows_updated.
// One multi-row UPSERT writes them all, so a restart never sees a position and
// counts that disagree.

const (
	counterSep       = "#"
	counterSlices    = "slices"
	counterModeDry   = "mode:dry-run"
	counterModeLive  = "mode:live"
	counterLabelPref = "label:"
)

// SentinelProgress is what a run has recorded under its key.
type SentinelProgress struct {
	Found      bool
	Done       bool
	NextSlice  int
	SlicesDone int
	Slices     int
	DryRun     bool
	Totals     Tally
}

// Counters flattens progress into the named counts stored under the key.
func Counters(p SentinelProgress) map[string]int64 {
	c := map[string]int64{
		"null_found":  p.Totals.NullFound,
		"derived":     p.Totals.Derived,
		"no_account":  p.Totals.NoAccount,
		"bad_json":    p.Totals.BadJSON,
		"written":     p.Totals.Written,
		counterSlices: int64(p.Slices),
	}
	if p.DryRun {
		c[counterModeDry] = 1
	} else {
		c[counterModeLive] = 1
	}
	for k, v := range p.Totals.Labels {
		c[counterLabelPref+k] = v
	}
	return c
}

// FromCounters is Counters' inverse, for the counts half of a stored progress.
func FromCounters(c map[string]int64) (t Tally, slices int, dryRun, liveRun bool) {
	t.Labels = map[string]int64{}
	for k, v := range c {
		switch {
		case k == "null_found":
			t.NullFound = v
		case k == "derived":
			t.Derived = v
		case k == "no_account":
			t.NoAccount = v
		case k == "bad_json":
			t.BadJSON = v
		case k == "written":
			t.Written = v
		case k == counterSlices:
			slices = int(v)
		case k == counterModeDry:
			dryRun = true
		case k == counterModeLive:
			liveRun = true
		case strings.HasPrefix(k, counterLabelPref):
			t.Labels[strings.TrimPrefix(k, counterLabelPref)] = v
		}
	}
	return t, slices, dryRun, liveRun
}

// CheckResumable refuses a stored progress this run cannot continue. A dry run's
// position in a live run would skip every slice the dry run counted and wrote
// nothing to; a different slice count would put the stored position at a
// boundary this run does not have.
func CheckResumable(key string, p SentinelProgress, dryRun bool, slices int) error {
	if !p.Found {
		return nil
	}
	if p.DryRun != dryRun {
		was, is := "a live run", "a dry run"
		if p.DryRun {
			was, is = "a dry run", "a live run"
		}
		return fmt.Errorf("cursor key %q was written by %s and this is %s; use a different --cursor-key", key, was, is)
	}
	if p.Slices != slices {
		return fmt.Errorf("cursor key %q was written with --slices=%d, this run has --slices=%d", key, p.Slices, slices)
	}
	return nil
}

// SentinelLoadQuery reads the key's row and all its counters in one statement.
// The range [key#, key$) is exactly the keys that start with "key#", since '$'
// sorts immediately after '#'.
func SentinelLoadQuery(key string) (string, []interface{}) {
	return "SELECT cursor_key, hsh, batches, rows_updated, done FROM " + CursorTable +
			" WHERE cursor_key = $1 OR (cursor_key >= $2 AND cursor_key < $3)",
		[]interface{}{key, key + counterSep, key + "$"}
}

// SentinelSaveQuery writes the position and every counter in one UPSERT.
func SentinelSaveQuery(key string, p SentinelProgress) (string, []interface{}) {
	var nextLo interface{}
	var userid interface{}
	if !p.Done {
		nextLo, userid = SliceAt(p.NextSlice, p.Slices).Lo, ""
	}

	counters := Counters(p)
	names := make([]string, 0, len(counters))
	for k := range counters {
		names = append(names, k)
	}
	sort.Strings(names)

	var values []string
	args := []interface{}{key, nextLo, userid, int64(p.SlicesDone), p.Totals.Written, p.Done}
	values = append(values, "($1, $2, $3, $4, $5, $6, now())")
	for _, name := range names {
		n := len(args)
		values = append(values, fmt.Sprintf("($%d, NULL, NULL, 0, $%d, $%d, now())", n+1, n+2, n+3))
		args = append(args, key+counterSep+name, counters[name], p.Done)
	}

	return "UPSERT INTO " + CursorTable +
			" (cursor_key, hsh, userid, batches, rows_updated, done, updated_at) VALUES " +
			strings.Join(values, ", "),
		args
}

// StoredRow is one row SentinelLoadQuery returned.
type StoredRow struct {
	Key     string
	Hsh     *int64
	Batches int64
	Count   int64
	Done    bool
}

// ProgressFromRows assembles what SentinelLoadQuery returned.
func ProgressFromRows(key string, rows []StoredRow) (SentinelProgress, error) {
	var p SentinelProgress
	counters := map[string]int64{}
	var nextLo *int64

	for _, r := range rows {
		if r.Key == key {
			p.Found = true
			p.Done = r.Done
			p.SlicesDone = int(r.Batches)
			nextLo = r.Hsh
			continue
		}
		counters[strings.TrimPrefix(r.Key, key+counterSep)] = r.Count
	}
	if !p.Found {
		return SentinelProgress{}, nil
	}

	var live bool
	p.Totals, p.Slices, p.DryRun, live = FromCounters(counters)
	if p.DryRun == live {
		return p, fmt.Errorf("cursor key %q has no single recorded mode; it was not written by --mode=sentinel", key)
	}
	if p.Slices == 0 {
		return p, fmt.Errorf("cursor key %q records no slice count; it was not written by --mode=sentinel", key)
	}
	if !p.Done && nextLo != nil {
		i, err := SliceIndexOf(*nextLo, p.Slices)
		if err != nil {
			return p, fmt.Errorf("cursor key %q: %w", key, err)
		}
		p.NextSlice = i
	}
	return p, nil
}

// SummaryLines is the end-of-run report. Labels are listed largest first.
func SummaryLines(p SentinelProgress) []string {
	mode := "live"
	if p.DryRun {
		mode = "dry-run"
	}
	t := p.Totals
	lines := []string{
		fmt.Sprintf("SUMMARY mode=%s slices=%d/%d done=%t", mode, p.SlicesDone, p.Slices, p.Done),
		fmt.Sprintf("  null_found  %d", t.NullFound),
		fmt.Sprintf("  derived     %d   <- migration 26 REMOVAL GATE: rows the rule attributes. Must be 0 for the gate to pass.", t.Derived),
		fmt.Sprintf("  no_account  %d", t.NoAccount),
		fmt.Sprintf("  bad_json    %d", t.BadJSON),
		fmt.Sprintf("  sentinel    %d   (no_account + bad_json: rows that get '')", t.Sentinel()),
		fmt.Sprintf("  written     %d", t.Written),
	}

	type kv struct {
		k string
		v int64
	}
	var ls []kv
	for k, v := range t.Labels {
		ls = append(ls, kv{k, v})
	}
	sort.Slice(ls, func(i, j int) bool {
		if ls[i].v != ls[j].v {
			return ls[i].v > ls[j].v
		}
		return ls[i].k < ls[j].k
	})
	for _, l := range ls {
		lines = append(lines, fmt.Sprintf("  by shape    %-40s %d", l.k, l.v))
	}
	return lines
}
