# openconstructor Pro: switching it on

Pro is $9.99/month through Patreon (GitHub Sponsors also works, if it is ever approved). It gives: kyvon-1 for every generation (with a daily allowance shown in %),
page analytics, export to a GitHub repository, and published pages without the badge. Everything free stays free.
Code: `server/pro.js` + `server/patreon.js` (worker), `pro.js` + `pro.css` (editor), `supabase/pro.sql` (database).

Until the steps below are done, nobody is Pro and everything works exactly as before.

## 1. Database

Run `supabase/pro.sql` in the Supabase SQL editor (after `publish.sql` and `manage.sql`).

Supabase → Authentication → Sign In / Providers → turn on **Allow manual linking** (GitHub export and
GitHub Sponsors link a GitHub account to an existing one).

## 2. Patreon

1. Become a creator at https://www.patreon.com/create, make a **$9.99/month** tier, publish the page
   (text ready in `promo/patreon-launch.md`). Payouts: Settings → Payouts → Payoneer or bank transfer.
2. API client: https://www.patreon.com/portal/registration/register-clients → Create Client
   - Redirect URIs: `https://openconstructor.pw/api/patreon/callback`
   - Client API Version: 2
3. Webhook: https://www.patreon.com/portal/registration/register-webhooks
   - URL: `https://openconstructor.pw/api/patreon/webhook`
   - Triggers: `members:create`, `members:update`, `members:delete`
4. Secrets and vars (PowerShell, from the project folder):

       npx wrangler secret put PATREON_CLIENT_SECRET    # "Client Secret" of the API client
       npx wrangler secret put PATREON_WEBHOOK_SECRET   # "Secret" shown next to the webhook

   In `wrangler.jsonc` → `vars`:
   `"PATREON_CLIENT_ID": "<Client ID>"`, `"PATREON_URL": "https://www.patreon.com/<your page>"`,
   optionally `"PATREON_TIER_ID": "<id>"` (without it any paid membership counts).

How it works for a buyer: joins on Patreon → in the editor: avatar → openconstructor Pro → "connect Patreon".

Giving Pro by hand (yourself, a gift):
`insert into public.pro_grants (user_id, until) values ('<auth user id>', now() + interval '30 days');`

### GitHub Sponsors (optional, only if the application gets approved)

Tier of $10 + webhook `https://openconstructor.pw/api/sponsors/webhook` (application/json) with a secret,
then `npx wrangler secret put SPONSORS_WEBHOOK_SECRET` and `"SPONSORS_URL"` in vars.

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

## 5. Deploy

    npm run deploy
    npm run deploy:domains

Custom domains drop the badge for Pro authors only if `SUPABASE_SERVICE_ROLE_KEY` is also set for the domains worker.
