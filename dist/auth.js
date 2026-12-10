// Entitlement Authorizer for GitHub Actions
const { appendFileSync, readFileSync } = require('node:fs');

function assertSafeLineValue(label, raw) {
  const value = String(raw ?? '').trim();
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`Invalid control characters in ${label}`);
  }
  return value;
}

function validateRemoteUrl(label, raw, allowLoopbackHttp) {
  let parsed;
  try {
    parsed = new URL(String(raw ?? '').trim());
  } catch {
    throw new Error(`Invalid ${label} URL.`);
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  if (parsed.protocol === 'https:' || (allowLoopbackHttp && parsed.protocol === 'http:' && isLoopback)) {
    return parsed;
  }
  throw new Error(`Insecure transport rejected: HTTPS is required for ${label} (${parsed.origin}).`);
}

async function reportVaultAuthFailure(controlPlaneUrl, grantToken, clientId, repository, errorMsg) {
  try {
    const eventPath = process.env.GITHUB_EVENT_PATH;
    if (!eventPath || !repository || !grantToken) return;
    const evt = JSON.parse(readFileSync(eventPath, 'utf8'));
    const pr = evt && evt.pull_request;
    const prNum = Number((pr && pr.number) || evt?.number || 0);
    if (!Number.isSafeInteger(prNum) || prNum <= 0) return;
    const prUrl = String((pr && pr.html_url) || `https://github.com/${repository}/pull/${prNum}`);
    const origin = new URL(controlPlaneUrl).origin;
    await fetch(`${origin}/api/ingest-metrics`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${grantToken}`,
      },
      body: JSON.stringify({
        client_id: clientId || repository,
        repo: repository,
        pr_number: prNum,
        pr_url: prUrl,
        credential_source: 'dashboard_vault',
        llm_verification: {
          verified: false,
          skipped: false,
          source: 'dashboard_vault',
          error: String(errorMsg || 'Dashboard Vault credential missing or invalid').slice(0, 240),
        },
        timestamp: new Date().toISOString(),
        findings: [],
        summary: { total: 0, confirmed: 0, falsePositive: 0, uncertain: 0, bySeverity: {} },
      }),
    }).catch(() => {});
  } catch {}
}

async function main() {
  const oidcUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const oidcToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  const controlPlaneUrl = (
    process.env.CONTROL_PLANE_URL ||
    process.env.MYCO_CONTROL_PLANE_URL ||
    'https://app.mycointelligence.com'
  ).trim().replace(/\/+$/, '');
  const audience =
    process.env.OIDC_AUDIENCE ||
    process.env.MYCO_OIDC_AUDIENCE ||
    'https://myco.intelligence';
  const repository = process.env.GITHUB_REPOSITORY;
  const runId = process.env.GITHUB_RUN_ID;

  if (!oidcUrl || !oidcToken) {
    console.error('::error::Missing GitHub Actions OIDC token environment. Ensure "permissions: id-token: write" is enabled.');
    process.exit(1);
  }

  try {
    validateRemoteUrl('controlPlaneUrl', controlPlaneUrl, true);
    const url = validateRemoteUrl('ACTIONS_ID_TOKEN_REQUEST_URL', oidcUrl, false);
    url.searchParams.set('audience', audience);

    const oidcRes = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: { Authorization: `Bearer ${oidcToken}` },
    });

    if (!oidcRes.ok) {
      throw new Error(`GitHub OIDC token request failed (HTTP ${oidcRes.status})`);
    }

    const { value: rawToken } = await oidcRes.json();
    if (!rawToken) throw new Error('Empty OIDC token received from GitHub');

    const authRes = await fetch(`${controlPlaneUrl}/api/v1/entitlements/authorize`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        oidc_token: rawToken,
        repository,
        run_id: runId,
      }),
    });

    const data = await authRes.json().catch(() => ({}));

    if (!authRes.ok || !data.authorized) {
      const code = data.code || `HTTP_${authRes.status}`;
      const reason = data.reason || data.error?.message || data.message || 'Authorization rejected by Myco Control Plane';
      console.error(`::error::Myco Authorization Denied [${code}]: ${reason}`);
      console.error('Please verify that the repository is connected in Myco and an active seat is assigned to the PR author.');
      process.exit(1);
    }

    const grantToken = assertSafeLineValue('grant_token', data.grant_token);
    const clientId = assertSafeLineValue('client_id', data.customer_id || data.client_id);

    if (!grantToken || !clientId) {
      throw new Error('Invalid authorization grant: missing grant_token or client_id');
    }

    // Mask secret grant token immediately
    console.log(`::add-mask::${grantToken}`);

    const credentialSource =
      data.credential_source === 'dashboard_vault' ? 'dashboard_vault' : 'github_secrets';

    const envLines = [
      `METRICS_API_KEY=${grantToken}`,
      `CLIENT_ID=${clientId}`,
      `METRICS_ENDPOINT=${assertSafeLineValue('controlPlaneUrl', controlPlaneUrl)}/api/ingest-metrics`,
      `MYCO_METRICS_ENDPOINT=${assertSafeLineValue('controlPlaneUrl', controlPlaneUrl)}/api/ingest-metrics`,
      `MYCO_CREDENTIAL_SOURCE=${credentialSource}`,
    ];

    if (credentialSource === 'dashboard_vault') {
      if (data.has_dashboard_credential === false) {
        const missingMsg = 'Myco Dashboard Vault is set as the credential source for this repository, but no active Vault API key is configured. Add a valid key in your Myco Dashboard.';
        await reportVaultAuthFailure(controlPlaneUrl, grantToken, clientId, repository, missingMsg);
        console.error(`::error::${missingMsg}`);
        process.exit(1);
      }

      const controlPlaneOrigin = new URL(controlPlaneUrl).origin;
      const credPath = typeof data.runner_credential_url === 'string' && data.runner_credential_url.trim()
        ? data.runner_credential_url.trim()
        : '/api/v1/runner/llm-credential';
      const credUrl = new URL(credPath, `${controlPlaneOrigin}/`);
      if (credUrl.origin !== controlPlaneOrigin) {
        throw new Error('Refusing runner credential URL outside the configured Myco Control Plane origin.');
      }

      const credRes = await fetch(credUrl.toString(), {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${grantToken}`,
          'X-GitHub-OIDC-Token': rawToken,
        },
        body: JSON.stringify({
          repository,
          ...(runId ? { run_id: runId } : {}),
        }),
      });

      const credData = await credRes.json().catch(() => ({}));
      if (!credRes.ok || !credData.api_key) {
        const credErr = credData.error || credData.message || `HTTP_${credRes.status}`;
        await reportVaultAuthFailure(controlPlaneUrl, grantToken, clientId, repository, credErr);
        console.error(`::error::Failed to fetch Dashboard Vault credential (${credData.code || credRes.status}): ${credErr}`);
        process.exit(1);
      }

      const vaultApiKey = assertSafeLineValue('api_key', credData.api_key);
      // Mask ephemeral decrypted LLM key immediately before writing env or logging anything else
      console.log(`::add-mask::${vaultApiKey}`);

      const rawProvider = assertSafeLineValue('provider', credData.provider || data.llm_provider || 'openai').toLowerCase();
      const normalizedProvider = rawProvider === 'xai' ? 'grok' : rawProvider;
      const vaultModel = credData.model_override ? assertSafeLineValue('model_override', credData.model_override) : '';
      const vaultBaseUrl = credData.base_url ? assertSafeLineValue('base_url', credData.base_url) : '';

      envLines.push(`MYCO_VAULT_API_KEY=${vaultApiKey}`);
      envLines.push(`MYCO_VAULT_PROVIDER=${normalizedProvider}`);

      if (normalizedProvider === 'anthropic') {
        if (vaultModel) envLines.push(`MYCO_VAULT_ANTHROPIC_MODEL=${vaultModel}`);
        if (vaultBaseUrl) envLines.push(`MYCO_VAULT_ANTHROPIC_BASE_URL=${vaultBaseUrl}`);
      } else if (normalizedProvider === 'grok') {
        if (vaultModel) envLines.push(`MYCO_VAULT_GROK_MODEL=${vaultModel}`);
        if (vaultBaseUrl) envLines.push(`MYCO_VAULT_GROK_BASE_URL=${vaultBaseUrl}`);
      } else if (normalizedProvider === 'groq') {
        if (vaultModel) envLines.push(`MYCO_VAULT_GROQ_MODEL=${vaultModel}`);
        if (vaultBaseUrl) envLines.push(`MYCO_VAULT_GROQ_BASE_URL=${vaultBaseUrl}`);
      } else {
        if (vaultModel) envLines.push(`MYCO_VAULT_LITELLM_MODEL=${vaultModel}`);
        if (vaultBaseUrl) envLines.push(`MYCO_VAULT_LITELLM_BASE_URL=${vaultBaseUrl}`);
      }
      console.log(`🔐 Ephemeral Dashboard Vault credential loaded cleanly for ${repository} (provider: ${normalizedProvider}).`);
    }

    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        `grant=${grantToken}\nclient_id=${clientId}\nmetrics_endpoint=${assertSafeLineValue('controlPlaneUrl', controlPlaneUrl)}/api/ingest-metrics\ncredential_source=${credentialSource}\n`
      );
    }

    if (process.env.GITHUB_ENV) {
      appendFileSync(process.env.GITHUB_ENV, `${envLines.join('\n')}\n`);
    }

    console.log(`✅ Myco review access authorized for ${repository} (Customer ID: ${clientId})`);
  } catch (err) {
    console.error(`::error::Authorization Error: ${err.message || err}`);
    process.exit(1);
  }
}

main();
