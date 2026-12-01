# S3 verifies the unresolved-observation safety path, not successful upload cleanup.
# The fake CLI confirms acceptance/counts, never qualified source-bound observation.
s3_source_manifest() {
  nx "$1" sh -c 'cd "/output-data/recordings/$1" && find . -type f -exec sha256sum {} + | sort' _ "$2"
}

s3_inventory_stamp() {
  ledger "SELECT CASE WHEN COUNT(*)=2 THEN MAX(lastSeenAt) ELSE 0 END stamp FROM room_sessions WHERE platform='douyin' AND roomSlug='$1' AND sessionBase='$2' AND workerId IN ('node-1','node-2')" | jq -er '.[0].stamp'
}

s3_inventory_advanced() {
  local stamp
  stamp=$(ledger "SELECT CASE WHEN COUNT(*)=2 THEN MIN(lastSeenAt) ELSE 0 END stamp FROM room_sessions WHERE platform='douyin' AND roomSlug='$1' AND sessionBase='$2' AND workerId IN ('node-1','node-2')" | jq -er '.[0].stamp')
  [[ $stamp =~ ^[0-9]+$ && $stamp -gt $3 ]]
}

s3_case() {
  local label=$1 room=$2 anchor=$3 srcdone=$4
  local END; END=$(( $(date +%s) - 3600 ))
  local arch=/output-data/config/biliup/fake-archive.jsonl
  local base_up base_ap source1 source2
  base_up=$(cx sh -c "grep '$anchor' $arch 2>/dev/null | grep -c '\"op\":\"upload\"'" | tr -d ' ')
  base_ap=$(cx sh -c "grep '$anchor' $arch 2>/dev/null | grep -c '\"op\":\"append\"'" | tr -d ' ')
  seed 1 "$anchor" "$room" "$END" 2 10
  seed 2 "$anchor" "$room" "$END" 2 10
  source1=$(s3_source_manifest 1 "$anchor"); source2=$(s3_source_manifest 2 "$anchor")
  expect_eq "$label/files" "node-1 baseline includes both sources and sidecars" "$(printf '%s\n' "$source1" | wc -l | tr -d ' ')" 4
  expect_eq "$label/files" "node-2 baseline includes both sources and sidecars" "$(printf '%s\n' "$source2" | wc -l | tr -d ' ')" 4
  local task; task=$(mk_task "$room" "$anchor")
  mk_rule "$task" '["node-1","node-2"]' \
    "{\"upload\":{\"mode\":\"upload\",\"private\":true},\"steps\":{\"burnDanmu\":true,\"burnLivechat\":false},\"cleanup\":{\"sourceAfterDone\":$srcdone,\"stageAfterDone\":true}}" >/dev/null
  api POST /api/hub/apply >/dev/null
  expect_eq "$label/API" "apply accepted" "$API_CODE" 202
  fin() { [[ $(job_state "$room") == needs_manual ]]; }
  # Retained fixture state must still obey the real persisted rate window.
  local rate_window hold_timeout
  rate_window=$(cx node -e 'console.log(require("/output-data/config/hub.config.json").resources?.uploadRateWindowMs ?? 600000)')
  hold_timeout=$(( (rate_window + 999) / 1000 + 360 ))
  if ! wait_for "$hold_timeout" fin; then
    sc_fail "$label: expected observation hold, got '$(job_state "$room")'"
    ledger "SELECT node,state,error FROM sync_node_states WHERE streamKey LIKE 'douyin:$room:%'"
    return
  fi
  expect_eq "$label/ledger" "one job held for observation" "$(job_count "$room")" 1
  local job journal
  job=$(ledger "SELECT state,error,uploadJournal FROM sync_jobs WHERE streamKey LIKE 'douyin:$room:%'" | jq '.[0]')
  journal=$(printf '%s' "$job" | jq '.uploadJournal|fromjson')
  expect_eq "$label/ledger" "only the create and append intents exist" "$(printf '%s' "$journal" | jq '.entries|length')" 2
  expect_eq "$label/ledger" "both receipts identify the same target archive" \
    "$(printf '%s' "$journal" | jq '.entries[0].ref == .entries[1].ref and .entries[0].ref.targetId == .identity.targetId')" true
  expect_eq "$label/ledger" "precise ambiguous append reason" \
    "$(printf '%s' "$journal" | jq -r '.failure.message')" \
    '[append-ambiguous] accepted submission: qualified observation is still required; evidence remains unresolved'
  expect_eq "$label/ledger" "failure remains ambiguous" "$(printf '%s' "$journal" | jq -r '.failure.ambiguous')" true
  expect_eq "$label/ledger" "merge, burn and initial upload completed" \
    "$(ledger "SELECT node FROM sync_node_states WHERE streamKey LIKE 'douyin:$room:%' AND node IN ('merge','burn_danmu','upload_plain') AND state='done' ORDER BY node" | jq -r 'map(.node)|join(",")')" burn_danmu,merge,upload_plain
  expect_eq "$label/ledger" "append is held rather than confirmed" \
    "$(ledger "SELECT state FROM sync_node_states WHERE streamKey LIKE 'douyin:$room:%' AND node='append_danmu'" | jq -r '.[0].state')" failed
  expect_eq "$label/ledger" "no cleanup authority completed" \
    "$(ledger "SELECT COUNT(*) n FROM sync_node_states WHERE streamKey LIKE 'douyin:$room:%' AND node LIKE 'clean_%' AND state='done'" | jq -r '.[0].n')" 0
  expect_eq "$label/ledger" "accepted append intent retains the created reference" \
    "$(printf '%s' "$journal" | jq '[.entries[]|select(.kind=="append" and .group=="append_danmu" and .state=="intent" and .proof=="accepted" and .ref.id!=null)]|length')" 1
  expect_eq "$label/ledger" "initial submission remains recorded without fabricated observation" \
    "$(printf '%s' "$journal" | jq '[.entries[]|select(.kind=="create" and .state=="submitted" and .proof=="created")]|length')" 1
  expect_eq "$label/ledger" "no journal entry claims observed completion" \
    "$(printf '%s' "$journal" | jq '[.entries[]|select(.proof=="observed" or (.state!="intent" and .state!="submitted"))]|length')" 0

  # Each reconcile call collects twice. Three later refreshes span at least two calls.
  local session stamp refresh refresh_timeout
  session=$(printf '%s\n' "$source1" | awk '$2 ~ /\.session\.json$/ { sub(/^\.\//,"",$2); sub(/\.session\.json$/,"",$2); print $2 }')
  stamp=$(s3_inventory_stamp "$room" "$session")
  expect_true "$label/ledger" "inventory baseline exists for both selected nodes" test "${stamp:-0}" -gt 0
  refresh_timeout=$(( ( $(recon_ms) * 3 + 999 ) / 1000 + 60 ))
  for refresh in 1 2 3; do
    if wait_for "$refresh_timeout" s3_inventory_advanced "$room" "$session" "${stamp:-0}"; then
      stamp=$(s3_inventory_stamp "$room" "$session")
      sc_pass "$label/ledger: selected-node inventory refresh $refresh observed"
    else
      sc_fail "$label/ledger: selected-node inventory refresh $refresh missing"
      break
    fi
  done
  expect_eq "$label/ledger" "reconciliation does not create another job" "$(job_count "$room")" 1
  expect_eq "$label/ledger" "reconciliation preserves manual state" "$(job_state "$room")" needs_manual
  expect_eq "$label/ledger" "receipt journal is unchanged across reconciliation" \
    "$(ledger "SELECT uploadJournal FROM sync_jobs WHERE streamKey LIKE 'douyin:$room:%'" | jq -c '.[0].uploadJournal|fromjson')" "$(printf '%s' "$journal" | jq -c .)"
  expect_eq "$label/ledger" "no destructive cleanup step executed" \
    "$(ledger "SELECT COUNT(*) n FROM sync_job_steps WHERE streamKey LIKE 'douyin:$room:%' AND step IN ('clean_source','clean_stage_src','clean_stage') AND phase IN ('start','done')" | jq -er '.[0].n')" 0
  expect_eq "$label/ledger" "no destructive cleanup node was dispatched" \
    "$(ledger "SELECT COUNT(*) n FROM sync_node_states WHERE streamKey LIKE 'douyin:$room:%' AND node IN ('clean_source','clean_stage_src','clean_stage')" | jq -er '.[0].n')" 0
  expect_eq "$label/files" "node-1 sources unchanged regardless cleanup flag" "$(s3_source_manifest 1 "$anchor")" "$source1"
  expect_eq "$label/files" "node-2 sources unchanged regardless cleanup flag" "$(s3_source_manifest 2 "$anchor")" "$source2"
  local expected_ts
  expected_ts=$(printf '%s\n' "$source1" | awk '$2 ~ /\.ts$/')
  expect_eq "$label/files" "staged source baseline has two TS files" "$(printf '%s\n' "$expected_ts" | awk 'NF { count++ } END { print count+0 }')" 2
  expect_true "$label/files" "staged sources retain original bytes" cx sh -c '
    set -eu
    room=$1; expected=$2
    set -- /output-data/stage/douyin_"${room}"_*
    [ "$#" -eq 1 ] && [ -d "$1" ]
    cd "$1"
    printf "%s\n" "$expected" | sha256sum -c -
  ' _ "$room" "$expected_ts"
  local stage="/output-data/stage/douyin_${room}_*"
  expect_true "$label/files" "merged and burned outputs retained" cx sh -c "test \$(find $stage -name '*.mp4' | wc -l) -ge 2"
  expect_true "$label/files" "generated subtitles retained" cx sh -c "test \$(find $stage -name '*.ass' | wc -l) -ge 1"
  expect_true "$label/files" "source XML retained in stage" cx sh -c "test \$(find $stage -name '*.xml' | wc -l) -ge 1"
  expect_eq "$label/files" "one initial upload, no replay" "$(( $(cx sh -c "grep '$anchor' $arch | grep -c '\"op\":\"upload\"'" | tr -d ' ') - ${base_up:-0} ))" 1
  expect_eq "$label/files" "one accepted append, no replay" "$(( $(cx sh -c "grep '$anchor' $arch | grep -c '\"op\":\"append\"'" | tr -d ' ') - ${base_ap:-0} ))" 1
  expect_eq "$label/files" "all fake submissions remain private without watermark" "$(cx sh -c "grep '$anchor' $arch | grep -vc '\"watermarkOff\":true,\"onlySelf\":true'" | tr -d ' ')" 0
  api GET "/api/hub/jobs?room=douyin.$room"
  expect_eq "$label/API" "jobs endpoint HTTP" "$API_CODE" 200
  expect_eq "$label/API" "job accurately reports manual state" "$(printf '%s' "$API_BODY" | jq -r '.jobs[0].state')" needs_manual
  api GET /api/hub/queue
  expect_eq "$label/API" "queue endpoint HTTP" "$API_CODE" 200
  expect_eq "$label/API" "held queue entry explicitly supplies all state fields" \
    "$(printf '%s' "$API_BODY" | jq --arg r ":$room:" '[.active[]|select(.streamKey|contains($r))] | length==1 and all(.[]; has("state") and has("phase") and has("resource") and has("currentNode") and has("queuePosition"))')" true
  expect_eq "$label/API" "held incident remains visible without a running resource claim" \
    "$(printf '%s' "$API_BODY" | jq --arg r ":$room:" '[.active[]|select(.streamKey|contains($r))]|map({state,phase,resource,currentNode,queuePosition})')" \
    "$(printf '%s' '[{"state":"needs_manual","phase":"waiting_manual","resource":null,"currentNode":null,"queuePosition":null}]' | jq .)"
}

scenario_s3() {
  sc_begin S3 "Ambiguous append: retain sources and receipts, never replay or clean"
  sc_require_fast_reconcile
  local R1=900010021 A1=sc-s3-keep R2=900010022 A2=sc-s3-del
  sc_cleanup_room $R1 $A1; sc_cleanup_room $R2 $A2
  s3_case keep $R1 $A1 false
  s3_case del $R2 $A2 true
  # Keep held evidence for inspection; the next run clears only these synthetic rooms.
}
