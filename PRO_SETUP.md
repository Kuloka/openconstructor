# openconstructor Pro: switching it on

Pro is $5/month through GitHub Sponsors. It gives: kyvon-1 for every generation (with a daily allowance shown in %),
page analytics, export to a GitHub repository, and published pages without the badge. Everything free stays free.
Code: `server/pro.js` (worker), `pro.js` + `pro.css` (editor), `supabase/pro.sql` (database).

Until the steps below are done, nobody is Pro and everything works exactly as before.

## 1. Database

Run `supabase/pro.sql` in the Supabase SQL editor (after `publish.sql` and `manage.sql`).

Supabase → Authentication → Sign In / Providers → turn on **Allow manual linking**, so people who signed up
with Google or e-mail can link GitHub from the Pro window.

## 2. GitHub Sponsors

1. Make a monthly tier of **$5** (anything ≥ `PRO_MIN_USD` counts) at github.com/sponsors/<you>/dashboard/tiers.
2. Webhook: github.com/sponsors/<you>/dashboard/webhooks → Add webhook
   - Payload URL: `https://openconstructor.pw/api/sponsors/webhook`
   - Content type: `application/json`
   - Secret: a long random string, then `npx wrangler secret put SPONSORS_WEBHOOK_SECRET` with the same string
3. Sponsors from before the webhook existed: add them by hand in SQL
   (`insert into public.sponsors (github_id, login, monthly) values (<id>, '<login>', 5);`).
4. Giving Pro by hand (yourself, a crypto payment, a gift):
   `insert into public.pro_grants (user_id, until) values ('<auth user id>', now() + interval '30 days');`

## 3. The Pro model

kyvon-1 on **RunPod Serverless** (vLLM worker, flex workers, scales to zero, billed per second).
The base model in FP8 fits a 48 GB card (L40S); the LoRA is loaded by the vLLM worker.

    npx wrangler secret put MODEL_BASE_URL     # https://api.runpod.ai/v2/<endpoint id>/openai/v1
    npx wrangler secret put MODEL              # the model/LoRA name the endpoint serves
    npx wrangler secret put MODEL_API_KEY      # RunPod API key

Backup when RunPod is cold, down or out of credit (OpenRouter, a strong Qwen):

    npx wrangler secret put FALLBACK_BASE_URL  # https://openrouter.ai/api/v1
    npx wrangler secret put FALLBACK_MODEL     # e.g. qwen/qwen4-35b-a3b
    npx wrangler secret put FALLBACK_API_KEY

Money limits (dollars; optional, defaults in brackets):
`BUDGET_PRO_USD` one Pro user per day [0.5] · `WEEK_DAYS_WORTH` a week = this many days [4] ·
`GLOBAL_PRO_DAILY_USD` all Pro users together per day [20] · `PRICE_IN_PER_M` / `PRICE_OUT_PER_M` what kyvon-1
costs per 1M tokens, for the meter [0.30 / 1.20]. When an allowance runs out, the free AI answers instead.

Cold starts: the first request after RunPod has scaled to zero waits while the weights load. The backup answers
meanwhile only if RunPod returns an error; set the endpoint's idle timeout higher if waits are too long.

## 4. House design rules

The design part of Kyvon's instructions lives in `.secrets/design-rules.md` (git-ignored: this repository is
public). It is added to every generation, free and Pro:

    Get-Content .secrets/design-rules.md -Raw | npx wrangler secret put DESIGN_RULES   # PowerShell

## 5. Vars

In `wrangler.jsonc` → `vars`: `"SPONSORS_URL": "https://github.com/sponsors/<you>"`, optionally `"PRO_MIN_USD": "5"`.
Then `npm run deploy`, and `npm run deploy:domains` so custom domains also drop the badge for Pro authors.
