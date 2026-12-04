# TeXlyre SSO test report

December 5, 2026. Testing used synthetic accounts in Codex Cloud. The public release image and the production stack are separate from the isolated browser environment.

| Acceptance test | Isolated evidence | Production |
| --- | --- | --- |
| New browser opens the dashboard after one Forgejo login | Chromium followed the real Forgejo 15 OAuth flow and opened the dashboard on the forked editor. The local sign-in and guest forms did not appear. | Deferred |
| Signed-out project share link | A second browser signed in as a different Forgejo member, kept the complete share URL and opened the same linked document. | Deferred |
| Same identity across browser sessions and token unlock | Portal tests verified that independent sessions get the same key. Chromium connected the Forgejo backup plugin, pushed a project and imported a remote file without a local password prompt. | Deferred |
| Switch people in one browser | A signed out, then B signed in to the same context. A's local project list was absent for B. | Deferred |
| Member and admin menu | Chromium verified Account and Forgejo links and Sign out. Admin was present for the administrator and absent for the member. | Deferred |
| TeXlyre sign-out and portal sign-out | Chromium verified that editor sign-out returns to portal sign-in and that Forgejo requires fresh credentials. Portal tests verified that revoking either side of the session family ends the other side. | Deferred |
| Disable user and terminate sync | The admin portal disabled the member, blocked their next editor request and closed their existing Yjs connections. Re-enabling required a fresh session. | Deferred |
| Offline editing and reconnect | Chromium cut the first browser's network with the project open. The editor accepted a local edit and the second browser received it after reconnection. | Deferred |
| Managed settings | Chromium changed the provider in localStorage. Reload restored WebSocket and displayed the disabled control and management note. | Deferred |
| Migrate local and guest data | Chromium created accounts with the genuine 0.14.1 frontend. The fork rejected a wrong old password, retained the existing user and project share IDs, decrypted the migrated token under the portal key, and moved a guest's project with explicit consent. | Deferred |
| Navigation across the portal, editor and Forgejo | Chromium opened the portal and Forgejo navigation. The Forgejo 15 `custom/extra_links` template rendered the correct TeXlyre and Account URLs. | Deferred |
| Identity is uncached and refuses cross-site requests | Portal tests verified 401 without a session, 403 for cross-origin Fetch Metadata, no-store and no CORS header. Chromium found no stored identity response or raw key after migration. | Deferred |
| Simultaneous and sequential collaboration | Two Chromium contexts joined a linked document, converged after concurrent edits, and received sequential edits through Yjs. | Deferred |
| Roll back to 0.14.1 | A disposable operator fixture restored the saved Compose environment. Chromium switched back to genuine 0.14.1 using the migrated browser profile. The old login screen opened, and the linked account's replaced password hash rejected its former password. The pre-rollout export is the recovery path for native login after rollback. | Deferred |
| Resource check | The patch adds no long-running service. Azure `free -h` and `docker stats --no-stream` are production measurements. | Deferred |

A cold offline launch can open the remembered profile up to the last verified session expiry. The browser retrieves the encryption key again when it reconnects. An already-open tab can keep using its in-memory key while offline. Rotating the portal secret changes every profile's key.

Five portal regression groups and 1,194 existing tests passed. A standalone Firefox ESR run could not complete its browser session in the Cloud sandbox. A Firefox pass remains pending.

GitHub Actions published `ghcr.io/sininliny/texlyre-frontend:frontend-v0.14.10-sso.1`. GHCR returned HTTP 200 using an anonymous registry token. The OCI index digest is `sha256:f90bf97e2a00a1a678bb6f2b43aa045f643a2bd8e47d5074ae5ac37a1b4beeeb`. The linux/amd64 manifest digest is `sha256:fd192f966b15d8564e1bca020e471ad8cab1f5fa0638495450ffd9ea1d57cc6`. [Image workflow](https://github.com/Sininliny/texlyre-admin/actions/runs/47449513101)
