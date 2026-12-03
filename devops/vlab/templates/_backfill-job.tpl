{{/*
The devops/backfill Job, shared by its two modes: messages-backfill-job.yaml
(--mode=backfill, Phase 1.5) and messages-sentinel-job.yaml (--mode=sentinel,
Phase 3.2). Each passes its values block as `cfg`, a resource name, and the
flags only its mode takes as `modeArgs`.

Why this is a Job rather than a port-forward, why `enabled` lives in the values
file rather than a --set, and why the DSN user is root: see the header of
messages-backfill-job.yaml and planning/backfill-in-cluster-job.md.
*/}}
{{- define "vlab.backfillJob" -}}
{{- $root := .root -}}
{{- $cfg := .cfg -}}
{{- $name := .name -}}
{{- $component := .component -}}
{{- $modeArgs := .modeArgs -}}
apiVersion: batch/v1
kind: Job
metadata:
  name: {{ $root.Release.Name }}-{{ $name }}
  labels:
    app.kubernetes.io/name: {{ $component }}
    app.kubernetes.io/instance: {{ $root.Release.Name }}
    app.kubernetes.io/managed-by: {{ $root.Release.Service }}
spec:
  # A restart is SAFE in both modes -- every write carries `AND account_id IS
  # NULL`, so redoing one updates nothing -- and with cursorKey set the position
  # is durable (devops/migrations/31-backfill-cursor.sql), so a restarted pod
  # resumes by itself. That is what makes a non-zero backoffLimit reasonable.
  backoffLimit: {{ $cfg.backoffLimit }}
  {{- if $cfg.activeDeadlineSeconds }}
  # DANGER: this KILLS the job when it expires, mid-batch, however much work is
  # left. The default is unset -- no deadline -- and unset is correct for a run
  # whose duration is a projection, not a guarantee. Anything under ~200000 is a
  # timer set to fire before the work can finish.
  activeDeadlineSeconds: {{ $cfg.activeDeadlineSeconds }}
  {{- end }}
  template:
    metadata:
      labels:
        app.kubernetes.io/name: {{ $component }}
        app.kubernetes.io/instance: {{ $root.Release.Name }}
    spec:
      restartPolicy: Never
      containers:
        - name: {{ $component }}
          image: "{{ $cfg.image.repository }}:{{ $cfg.image.tag }}"
          imagePullPolicy: {{ $cfg.image.pullPolicy }}
          args:
            # The default is the literal relative path `devops/sql`, resolved
            # against the working directory (main.go:74), which does not exist
            # in the image. Omitting this is an immediate startup failure.
            - "--sql-dir=/app/sql"
            # REQUIRED. Without it the process blocks forever on a confirmation
            # prompt -- and because the DSN says vprod, that prompt demands the
            # word "vprod" on a stdin no Job has.
            - "--yes"
            {{- range $modeArgs }}
            - {{ . | quote }}
            {{- end }}
            - "--statement-timeout={{ $cfg.statementTimeout }}"
            {{- if $cfg.cursorKey }}
            - "--cursor-key={{ $cfg.cursorKey }}"
            {{- end }}
            {{- range $cfg.extraArgs }}
            - {{ . | quote }}
            {{- end }}
          env:
            - name: BACKFILL_DSN
              # ############################################################
              # THE USER IS `root`, AND IT HAS TO BE.
              #
              # Every service in this chart connects as `chatroach`. That user
              # holds only INSERT and SELECT on chatroach.messages -- verified
              # on vprod 2026-08-26 with SHOW GRANTS -- so a backfill running as
              # it would fail on its FIRST UPDATE, after connecting cleanly and
              # printing a healthy-looking banner. Widening the service user's
              # grants to suit a one-off migration would be the wrong trade in
              # the wrong direction, and permanent.
              #
              # The host is $root.Values.chatbaseHost, the same anchor every service
              # reads. It is not restated here: a second copy of the database
              # host is a second copy that can disagree, and this one would
              # disagree while pointed at a real database that is not this one.
              # ############################################################
              value: {{ $cfg.dsn | default (printf "postgres://root@%s:26257/chatroach?sslmode=disable" $root.Values.chatbaseHost) | quote }}
          resources:
            # Deliberately small. Per devops/backfill/README.md the expressions
            # run SERVER-SIDE and `content` never crosses the wire -- this
            # process issues UPDATEs and moves a cursor. The 41 hours are spent
            # in CockroachDB, not here.
            {{- toYaml $cfg.resources | nindent 12 }}
{{- end }}
