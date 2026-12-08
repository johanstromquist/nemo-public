# Nemo web shell on SSI Azure

This proposal adds the Nemo web shell to the SSI sandbox and connects it as a client of the independent Headscale service described in the private planning document “Headscale remote-access service for SSI.” Headscale is not hosted or operated by Nemo or by the sandbox.

## Sandbox deployment

Deploy the existing `nemo-web-shell` container to one small Linux App Service using the sandbox's shared App Service Plan, Container Registry, Key Vault, PostgreSQL server, and GitHub OIDC deployment pattern. Use the existing health endpoint and HTTPS-only configuration. Pin the container by immutable commit image tag. Do not create a new PostgreSQL server or dedicated hosting plan.

Create a separate database and least-privilege database login for the web shell on the existing shared PostgreSQL server. Store its TLS-protected connection string in the sandbox Key Vault and provide it to the container through a Key Vault reference. Keep web-shell sessions, account mappings, and pairing data in this database. Use the sandbox's existing database backup and restore controls.

## Headscale client connection

The web shell joins Headscale as `tag:nemo-hub`. App Service cannot provide the privileged `/dev/net/tun` device and `NET_ADMIN` capability required by the current Compose Tailscale sidecar. Use Tailscale userspace networking in the web-shell container, started with `tailscaled --tun=userspace-networking`, or an equivalent supported `tsnet` integration. The process uses a single-use Headscale pre-auth key scoped to `tag:nemo-hub`, stores its node identity in persistent App Service storage, and exposes only a local SOCKS5 or HTTP proxy to the web-shell process. The web-shell Node client must explicitly route overlay HTTP requests through that proxy (for example, with an `undici` proxy dispatcher); setting proxy environment variables alone is not sufficient. The proxy listens only on loopback and is not exposed publicly.

Userspace mode avoids a privileged TUN device but requires application traffic to use the userspace proxy or embedded `tsnet` API. It does not provide a general-purpose container network interface. The integration needs a code change because the current web-shell HTTP client does not configure a userspace Tailscale proxy. Validate the HTTP and server-sent events (SSE) proxy paths and Headscale control connection with the selected integration before production. If App Service cannot preserve sidecar state or support the selected process arrangement, use `tsnet` in-process or request a supported hosting option; do not grant privileged host networking to App Service.

Headscale grants `tag:nemo-hub` access only to `tag:nemo-node` on the Nemo remote service port. Desktop enrollment remains account-scoped in the web shell and uses separate single-use `tag:nemo-node` keys. The web shell's Headscale API key and hub enrollment key are distinct secrets stored in Key Vault. Nemo cannot modify shared Headscale policy or issue keys for other projects.

## Entra sign-in

Use a dedicated single-tenant Entra web application registration for the web shell and a dedicated security group. Configure Authorization Code flow with PKCE `S256`, exact callback `https://<nemo-host>/auth/callback`, signed `RS256` ID tokens validated against the tenant issuer's JWKS, and a client secret held in Key Vault. Set the application to fail closed on tenant, issuer, signature, audience, nonce, or allowed-group mismatch. Apply Conditional Access requiring MFA for the Nemo application and approved group. Keep the existing account ownership checks and passkey approval flow.

## Incremental cost

Use the existing shared App Service Plan, registry, Key Vault, monitoring, and PostgreSQL server. Incremental cost is the web-shell database/storage allocation, image storage, Key Vault operations, logs, and traffic. The design adds no PostgreSQL server, dedicated host, or dedicated App Service Plan. Use the smallest sandbox database allocation and existing monitoring/backup policies.

## Responsibilities

### We do

- Adapt the container deployment to the sandbox App Service and build/publish immutable images to the shared registry through the approved repository deploy pattern.
- Create the web-shell database/login and Key Vault secret using the sandbox's documented delegated provisioning process, then configure the app's Key Vault reference.
- Configure userspace Tailscale networking, persistent hub identity, local proxy routing, health checks, and the `tag:nemo-hub` client configuration.
- Implement Entra OIDC validation, group authorization, session handling, and application configuration supported by our granted rights.
- Maintain deployment, application monitoring, upgrades, and application-level restore checks.

### SSI IT checklist

1. Grant `<nemo-web-shell-deploy-identity>` the sandbox-approved deployment role on `<sandbox-resource-group>` and `<sandbox-acr>`; our current Azure identity cannot read the target sandbox subscription or resource group.
3. Create or approve the single-tenant Entra web app registration `<nemo-web-shell-app-name>` in `<ssi-tenant-id>` and set its redirect URI to `https://<nemo-host>/auth/callback`.
4. Create the Entra security group `<nemo-web-shell-access-group>` and require MFA through Conditional Access for that group and application.
5. Confirm whether sandbox App Service outbound policy permits TCP 443 to `<headscale-host>` and the Entra issuer/JWKS endpoints; if blocked, allow those destinations and provide `<nemo-host>` in `<approved-dns-zone>`.
6. Confirm the sandbox database provisioning process can create the dedicated database login and Key Vault reference for `<nemo-web-shell-app-id>`; specify any required TLS mode and the database backup retention.
