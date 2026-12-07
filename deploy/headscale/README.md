# Headscale container package

This package builds one `ghcr.io/johanstromquist/nemo-headscale:<tag>` OCI image for `linux/arm64` and `linux/amd64`. The image is a small wrapper around the pinned official Headscale `0.29.8` image. It renders the mounted template at startup without a shell, stores runtime data in a persistent volume, and includes a container health check that calls Headscale's `/health` endpoint.

The Compose file publishes only TCP `443` and UDP `3478`. Its HuJSON grants allow only `tag:nemo-hub` to initiate TCP `443` to `tag:nemo-node`; all other traffic is denied. No route or exit-node auto-approvers are configured. The package does not put credentials or private addresses in the image or sample files.

## Build and publish the same multi-architecture tag

Run the build on a self-hosted builder with Docker Buildx and authenticated access to GitHub Container Registry. Do not add a GitHub-hosted Actions workflow for this package.

1. Select the pinned upstream version and a new package tag, then run:

   ```sh
   export HEADSCALE_VERSION=0.29.8
   export NEMO_HEADSCALE_TAG=0.29.8-nemo.1
   ./deploy/headscale/build-multiarch.sh
   ```

2. The script publishes both architectures in one manifest at `ghcr.io/johanstromquist/nemo-headscale:$NEMO_HEADSCALE_TAG`. Sign in with `docker login ghcr.io` before running it. The script does not read or print credentials.
3. Use the same tag on the Mac mini and the Azure Linux VM. Docker selects the matching architecture from the same manifest.

## Configure a deployment

1. Copy `deploy/headscale/` to the host's deployment directory and copy `.env.example` to `.env`.
2. Set `NEMO_HEADSCALE_TAG` to the published tag and replace `HEADSCALE_SERVER_URL` with the public HTTPS address. Keep the same setting names and template on every host.
3. Supply the Noise private key as a protected file at `HEADSCALE_NOISE_PRIVATE_KEY_FILE`. Obtain its value from the approved secret store. Do not generate a replacement on a running deployment. Headscale expects this key to remain stable across restarts and restores.
   Before enrolling tagged devices, add the designated Headscale administrator identity to `group:headscale-admins` in `acl.hujson`. The sample group is empty so no user can assign either tag until an operator configures it.
4. Choose one TLS mode:
   - `acme`: Headscale obtains its certificate using TLS-ALPN-01 on public TCP `443`. Set the public DNS record before first start.
   - `proxy`: terminate TLS at a trusted local reverse proxy and set `HEADSCALE_HTTPS_BIND=127.0.0.1:8080`. The proxy must preserve the Headscale HTTP/DERP upgrade paths. UDP `3478` remains directly published to Headscale.
5. Keep the host firewall closed except for TCP `443` and UDP `3478`. Do not put Headscale behind Cloudflare Proxy or a tunnel; its DERP/STUN traffic needs the direct path.
6. Start the service and verify its health:

   ```sh
   docker compose config
   docker compose up -d headscale
   docker compose ps
   curl --fail https://hs.example.org/health
   ```

   Replace the example hostname with the value configured in `.env`.

## Mac mini deployment

Use the requested host directory with Colima and Docker Compose:

```sh
mkdir -p "$HOME/srv/containers/headscale/secrets"
cd "$HOME/srv/containers/headscale"
cp /path/to/deploy/headscale/compose.yaml .
cp /path/to/deploy/headscale/acl.hujson .
cp /path/to/deploy/headscale/.env.example .env
```

Place the approved Noise key in `secrets/noise_private.key`, set `HEADSCALE_NOISE_PRIVATE_KEY_FILE=./secrets/noise_private.key`, edit `.env`, then run the configuration and startup commands above. Keep the key file readable only by the operator and the container runtime. If the gateway forwards public traffic, forward only TCP `443` and UDP `3478` to this host.

To use the optional local PostgreSQL container, first create a protected `secrets/postgres_password` file, set `HEADSCALE_DATABASE_TYPE=postgres` and `HEADSCALE_POSTGRES_PASSWORD_FILE=./secrets/postgres_password`, then start with `docker compose --profile postgres up -d`. SQLite remains the default. For a managed PostgreSQL service, set the database host, TLS mode and protected password-file path; do not publish the database port.

## Azure Linux VM deployment

Use the same files, image tag and Compose command on a supported Linux VM. Store the Noise key and any PostgreSQL password in Azure Key Vault, then expose them to the host through the VM's approved secret-delivery mechanism as files referenced by `.env`. Use a managed PostgreSQL server or the optional local PostgreSQL profile. Restrict inbound traffic to TCP `443` and UDP `3478`, and use the VM's direct public address or a UDP-capable network path. The Compose file does not create Azure resources or configure the host firewall.

Azure Container Apps can run HTTP/TCP ingress but does not provide inbound UDP ingress. Since the embedded DERP configuration requires UDP `3478`, a Container Apps-only deployment cannot satisfy this package's network contract. Use an Azure Linux VM, or design and validate a separate UDP-capable network service before considering Container Apps.

## Encrypted backups

Back up the Headscale database, Noise private key, ACL and deployment configuration together. Restore the same Noise key before starting the service. Store only encrypted backups off-host and restrict access to the encryption recipient key.

For SQLite, stop Headscale before copying the named volume so the database and WAL files are consistent. For the optional PostgreSQL container, use `pg_dump` instead of copying the live database volume. Include the secret files in the archive only inside the encryption pipeline:

```sh
docker compose stop headscale
# SQLite: stream the stopped database volume and deployment files directly into age.
docker run --rm -v nemo-headscale_headscale_data:/volume:ro -v "$PWD:/backup:ro" debian:bookworm-slim \
  sh -c 'tar -czf - -C /volume . -C /backup .env compose.yaml acl.hujson secrets' \
  | age -r '<backup-recipient-public-key>' -o headscale-sqlite-backup.tar.gz.age

# PostgreSQL alternative: encrypt the database dump and deployment files as separate streams.
docker compose exec -T postgres pg_dump -U headscale headscale \
  | age -r '<backup-recipient-public-key>' -o headscale-postgres-backup.sql.age
tar -czf - .env compose.yaml acl.hujson secrets \
  | age -r '<backup-recipient-public-key>' -o headscale-config-and-secrets.tar.gz.age
```

The SQLite command streams the database volume, config and Noise key into one encrypted file without staging plaintext. The PostgreSQL commands stream the database dump and config/Noise key into separate encrypted files. Verify the encrypted backup set can be decrypted and restored in an isolated test before relying on it.
