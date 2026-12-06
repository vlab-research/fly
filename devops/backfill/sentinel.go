package main

// --mode=sentinel: the functional core.
//
// Finds every chatroach.messages row whose account_id is still NULL and decides
// what to write: the derived account when the backfill rule can attribute the
// row, otherwise the user's only account when they have exactly one, otherwise
// the sentinel ''. With --dry-run nothing is written, and the run is migration
// 26's REMOVAL GATE, sliced, exact and resumable.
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

// Outcome is what happened to one NULL row. Every row has exactly one.
type Outcome string

const (
	// OutcomeDerived: the backfill rule attributes this row. Any of these means
	// the backfill did not finish, and it is the REMOVAL GATE's numerator.
	OutcomeDerived Outcome = "derived"
	// OutcomeInferred: the rule finds no account, and the row's user has exactly
	// one account elsewhere in messages. That account is the row's true value,
	// and the one scoped replay already reads it into (decision D5).
	OutcomeInferred Outcome = "inferred_single_account"
	// OutcomeNoOtherAccount: the rule finds none and the user has no account
	// anywhere else either. The row gets the sentinel.
	OutcomeNoOtherAccount Outcome = "no_other_account"
	// OutcomeAmbiguous: the rule finds none and the user has two or more
	// accounts, so choosing one would be a guess. The row gets the sentinel.
	OutcomeAmbiguous Outcome = "ambiguous"
)

// Reason is why a row gets the account it gets. Accounts is the size of the
// user's candidate set, which is what tells the two sentinel outcomes apart.
type Reason struct {
	Outcome  Outcome
	Accounts int
}

func (r Reason) String() string {
	if r.Outcome == OutcomeAmbiguous {
		return fmt.Sprintf("%s (%d accounts)", r.Outcome, r.Accounts)
	}
	return string(r.Outcome)
}

// Candidates is the user's distinct real accounts: neither ” nor repeated. ”
// is the sentinel this pass writes, and counting it as an account would turn a
// user with one real account into an ambiguous one.
func Candidates(accounts []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, a := range accounts {
		if a == SentinelAccount || seen[a] {
			continue
		}
		seen[a] = true
		out = append(out, a)
	}
	sort.Strings(out)
	return out
}

// ResolveAccount decides one NULL row's account: the rule's when it derives one;
// otherwise the user's only account, when they have exactly one; otherwise ”.
// userAccounts is every account_id the user has in messages. Content that is not
// JSON still has a userid, so it is inferred like any other row.
func ResolveAccount(r NullRow, userAccounts []string) (string, Reason) {
	if r.Account != nil {
		return *r.Account, Reason{Outcome: OutcomeDerived}
	}
	c := Candidates(userAccounts)
	switch len(c) {
	case 0:
		return SentinelAccount, Reason{Outcome: OutcomeNoOtherAccount}
	case 1:
		return c[0], Reason{Outcome: OutcomeInferred, Accounts: 1}
	default:
		return SentinelAccount, Reason{Outcome: OutcomeAmbiguous, Accounts: len(c)}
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

// Decision is a write together with the reason for it.
type Decision struct {
	Write
	Reason Reason
}

// Decide is ResolveAccount plus the platform: a row gets the rule's platform
// when it derives one, whichever way its account was found.
func Decide(r NullRow, userAccounts []string) Decision {
	acct, why := ResolveAccount(r, userAccounts)
	w := Write{Hsh: r.Hsh, UserID: r.UserID, Account: acct}
	if r.Platform != nil {
		w.Platform = *r.Platform
	}
	return Decision{Write: w, Reason: why}
}

// Tally is the counts for one slice or a whole run. Derived, Inferred,
// NoOtherAccount and Ambiguous partition NullFound. BadJSON cuts across them:
// it counts rows whose content is not JSON, whatever their outcome.
type Tally struct {
	NullFound      int64
	Derived        int64
	Inferred       int64
	NoOtherAccount int64
	Ambiguous      int64
	BadJSON        int64
	// Written is rows the UPDATEs changed. Always 0 in a dry run. Less than
	// NullFound in a live run means some rows were filled by someone else
	// between the read and the write.
	Written int64
	Labels  map[string]int64
}

// Sentinel is the number of rows that get ”.
func (t Tally) Sentinel() int64 { return t.NoOtherAccount + t.Ambiguous }

func (t Tally) Plus(o Tally) Tally {
	out := Tally{
		NullFound:      t.NullFound + o.NullFound,
		Derived:        t.Derived + o.Derived,
		Inferred:       t.Inferred + o.Inferred,
		NoOtherAccount: t.NoOtherAccount + o.NoOtherAccount,
		Ambiguous:      t.Ambiguous + o.Ambiguous,
		BadJSON:        t.BadJSON + o.BadJSON,
		Written:        t.Written + o.Written,
		Labels:         map[string]int64{},
	}
	for k, v := range t.Labels {
		out.Labels[k] += v
	}
	for k, v := range o.Labels {
		out.Labels[k] += v
	}
	return out
}

// UsersToLookUp is the distinct userids whose rows the rule cannot attribute:
// the only rows whose outcome depends on the user's other accounts.
func UsersToLookUp(rows []NullRow) []string {
	seen := map[string]bool{}
	var out []string
	for _, r := range rows {
		if r.Account == nil && !seen[r.UserID] {
			seen[r.UserID] = true
			out = append(out, r.UserID)
		}
	}
	sort.Strings(out)
	return out
}

// SlicePlan is everything decided about one slice before any write happens.
type SlicePlan struct {
	Tally  Tally
	Writes []Write
	// Notable is every row that is not a plain inference: derived rows (the gate
	// expects none) and the rows that get ''. They are listed for a human.
	Notable []Decision
}

// PlanSlice decides every row, given each user's accounts as the lookup found
// them. A user missing from userAccounts has none.
func PlanSlice(rows []NullRow, userAccounts map[string][]string) SlicePlan {
	p := SlicePlan{Tally: Tally{Labels: map[string]int64{}}}
	for _, r := range rows {
		p.Tally.NullFound++
		p.Tally.Labels[Label(r)]++
		if !r.ValidJSON {
			p.Tally.BadJSON++
		}

		d := Decide(r, userAccounts[r.UserID])
		p.Writes = append(p.Writes, d.Write)

		switch d.Reason.Outcome {
		case OutcomeDerived:
			p.Tally.Derived++
		case OutcomeInferred:
			p.Tally.Inferred++
		case OutcomeNoOtherAccount:
			p.Tally.NoOtherAccount++
		case OutcomeAmbiguous:
			p.Tally.Ambiguous++
		}
		if d.Reason.Outcome != OutcomeInferred {
			p.Notable = append(p.Notable, d)
		}
	}
	return p
}

// --- Looking up a user's accounts ---

// AccountCursor is one user's position in the account lookup: the next account
// wanted is the smallest one greater than After.
type AccountCursor struct {
	UserID string
	After  string
}

// NextAccountQuery finds, for each cursor, the user's next account after
// cursor.After in messages_userid_account_timestamp_idx, or no row when there
// is none. Starting from After = ” skips both NULL and ” (NULL > ” is never
// true), so only real accounts are found.
//
// Each user is its own uncorrelated LIMIT 1 branch, and that is the point: every
// branch is one index seek that reads one entry. A correlated, LATERAL or
// recursive form is decorrelated by the optimizer into a lookup join that reads
// every one of the user's index entries, and this index stores `content`.
// Repeating the query from each user's last answer walks their distinct
// accounts in N+1 seeks however many messages they have.
//
// AS OF SYSTEM TIME as in SliceReadQuery: lock-free, and no conflict with
// scribble.
func NextAccountQuery(cs []AccountCursor, asOf string) (string, []interface{}) {
	aost := ""
	if asOf != "" {
		aost = fmt.Sprintf(" AS OF SYSTEM TIME '%s'", asOf)
	}

	branches := make([]string, len(cs))
	args := make([]interface{}, 0, 2*len(cs))
	for i, c := range cs {
		u, a := 2*i+1, 2*i+2
		branches[i] = fmt.Sprintf(`(SELECT $%d::STRING AS userid, account_id
     FROM chatroach.messages@messages_userid_account_timestamp_idx
    WHERE userid = $%d AND account_id > $%d::STRING
    ORDER BY account_id LIMIT 1)`, u, u, a)
		args = append(args, c.UserID, c.After)
	}

	return fmt.Sprintf("SELECT userid, account_id FROM (\n   %s\n)%s",
		strings.Join(branches, "\n   UNION ALL "), aost), args
}

// AdvanceCursors records one round's answers and returns the cursors still open:
// those that found an account, now positioned after it. found maps a userid to
// the account the round found for it.
func AdvanceCursors(acc map[string][]string, cs []AccountCursor, found map[string]string) []AccountCursor {
	var next []AccountCursor
	for _, c := range cs {
		a, ok := found[c.UserID]
		if !ok {
			continue
		}
		acc[c.UserID] = append(acc[c.UserID], a)
		next = append(next, AccountCursor{UserID: c.UserID, After: a})
	}
	return next
}

// Chunk splits writes into UPDATEs of at most size rows, so no statement holds
// more than a handful of row locks, and lookups into statements of bounded size.
func Chunk[T any](ws []T, size int) [][]T {
	var out [][]T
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
		"null_found":                  p.Totals.NullFound,
		"derived":                     p.Totals.Derived,
		string(OutcomeInferred):       p.Totals.Inferred,
		string(OutcomeNoOtherAccount): p.Totals.NoOtherAccount,
		string(OutcomeAmbiguous):      p.Totals.Ambiguous,
		"bad_json":                    p.Totals.BadJSON,
		"written":                     p.Totals.Written,
		counterSlices:                 int64(p.Slices),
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
		case k == string(OutcomeInferred):
			t.Inferred = v
		case k == string(OutcomeNoOtherAccount):
			t.NoOtherAccount = v
		case k == string(OutcomeAmbiguous):
			t.Ambiguous = v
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
		fmt.Sprintf("  null_found               %d", t.NullFound),
		fmt.Sprintf("  derived                  %d   <- migration 26 REMOVAL GATE: rows the rule attributes. Must be 0 for the gate to pass.", t.Derived),
		fmt.Sprintf("  inferred_single_account  %d   (the user's only account)", t.Inferred),
		fmt.Sprintf("  no_other_account         %d   (gets '')", t.NoOtherAccount),
		fmt.Sprintf("  ambiguous                %d   (2+ accounts; gets '')", t.Ambiguous),
		fmt.Sprintf("  bad_json                 %d   (content not JSON, counted in the outcomes above too)", t.BadJSON),
		fmt.Sprintf("  sentinel                 %d   (no_other_account + ambiguous: rows that get '')", t.Sentinel()),
		fmt.Sprintf("  written                  %d", t.Written),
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
		lines = append(lines, fmt.Sprintf("  by shape                 %-40s %d", l.k, l.v))
	}
	return lines
}
