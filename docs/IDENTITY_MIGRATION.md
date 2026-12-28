# AVRONE Agent Network identity migration

## Product identity

The public product name is **AVRONE Agent Network**. Its agent orchestration method is **Parallel Specialist Synthesis**. The interface, package metadata, agent-facing descriptions and outbound user-agent identify the project with this independent name and original terminology.

External APIs, protocols and model identifiers may still be named accurately in connector documentation and configuration. Those are factual interoperability references, not product branding or claims of sponsorship.

## Compatibility boundary retained in this release

This is a product identity change, not a destructive deployment rename. The following identifiers are intentionally retained because scripts, existing installations, saved profile state or external integrations may depend on them:

- Docker Compose service and container key: `grok-bot`.
- Environment-variable prefix: `GROK_*`.
- Existing agent IDs such as `grok-main`, `grok-researcher`, `grok-scout` and `grok-engineer`.
- Existing local-storage token key `grokbot.apiToken` as a one-time migration source.
- The operator-managed `X_ACCOUNT` value, which may name an external account and is not a product identity field.

The browser console writes the token to `avroneAgentNetwork.apiToken` while retaining a read fallback for the prior key. Existing profile IDs are preserved while visible agent names and prompts use the AVRONE identity.

## Deferred migration

Do not rename the GitHub repository, Docker service/container, volumes, networks, environment-variable prefix, persisted agent IDs or user-owned account handles as part of this documentation/branding change. A later migration must provide:

1. New names plus compatibility aliases for at least one release.
2. A migration for stored configuration, agent profiles, local-storage keys and service discovery.
3. Backup and rollback instructions that preserve all data volumes and generated artifacts.
4. Compose validation and live bridge tests against both old and new service names.
5. A deprecation window and a tested removal plan before any old identifier is deleted.

No running installation is changed by this branch. No containers, volumes, credentials or persistent data are renamed or removed.
