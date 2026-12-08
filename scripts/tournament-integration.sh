#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted ]] || { echo "Run only on the disposable GitHub-hosted runner"; exit 1; }
for f in .env .env.local .env.development .env.development.local; do
  if [[ -e "$f" ]]; then echo "Refusing to use dotenv files"; exit 1; fi
done
unset E2E_TEST_MODE BREVO_API_KEY BREVO_FROM_EMAIL BREVO_FROM_NAME
root="$PWD"
stack="${RUNNER_TEMP:?}/tournament-stack"
mkdir "$stack"
(cd "$stack" && supabase init)
cp -R "$root/supabase/migrations" "$stack/supabase/"
log=$(mktemp)
pid=
cleanup() {
  if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; fi
  rm -f "$log"
}
trap cleanup EXIT
(cd "$stack" && supabase start -x studio,analytics,logflare,vector,imgproxy,edge-runtime >/dev/null)
export NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321
fields=$(cd "$stack" && supabase status --output json)
export NEXT_PUBLIC_SUPABASE_ANON_KEY=$(node -e 'let s=""; process.stdin.on("data",d=>s+=d).on("end",()=>{let j=JSON.parse(s);process.stdout.write(j.ANON_KEY||j.PUBLISHABLE_KEY||"")})' <<< "$fields")
export TOURNAMENT_FIXTURE_SERVICE_KEY=$(node -e 'let s=""; process.stdin.on("data",d=>s+=d).on("end",()=>{let j=JSON.parse(s);process.stdout.write(j.SERVICE_ROLE_KEY||j.SECRET_KEY||"")})' <<< "$fields")
unset fields
[[ -n "$NEXT_PUBLIC_SUPABASE_ANON_KEY" && -n "$TOURNAMENT_FIXTURE_SERVICE_KEY" ]]
export TOURNAMENT_APP_URL=http://127.0.0.1:3100
env -u TOURNAMENT_FIXTURE_SERVICE_KEY ./node_modules/.bin/next dev --hostname 127.0.0.1 --port 3100 >"$log" 2>&1 &
pid=$!
ready=false
for i in {1..60}; do
  if curl --fail --silent --max-time 5 "$TOURNAMENT_APP_URL/login" >/dev/null; then ready=true; break; fi
  kill -0 "$pid"
  sleep 2
done
if [[ "$ready" != true ]]; then tail -n 40 "$log"; exit 1; fi
node --test tests/integration/tournament.test.mjs
