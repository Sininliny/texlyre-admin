# TeXlyre Accounts test report

Local and Codex Cloud testing on December 4, 2026. The Azure VM, its data, and RustDesk were outside these test runs. The acceptance column records what remains on the deployed stack.

| Acceptance check | Local evidence | Deployed acceptance |
| --- | --- | --- |
| Signed-out editor redirect and rejected sync upgrade | Traefik 3.7.0 returned a 302 to the expected editor account route. A WebSocket upgrade with the expected Origin and no session returned 401. Wrong Origin returned 403 at the proxy. | Pending |
| Two signed-in clients and catch-up after reconnect | Two independent Chromium contexts running TeXlyre 0.14.1 loaded one linked document through `@y/websocket-server` 0.1.1. The second browser received the first edit and caught up after its tab reopened. A separate protocol test with BroadcastChannel disabled checked the stored update in LevelDB. | Pending on the Azure VM |
| Signed-out share link returns to the same project | On Codex Cloud, Chromium opened a real project share URL while signed out. After Forgejo 15 OAuth, the full URL was restored and the linked document opened in TeXlyre 0.14.1. A separate fixture also preserved a query string. | Pending with actual project |
| Assisted-only and invite reuse, expiry and revocation | Portal tests rejected the sign-up page and POST, accepted one concurrent use of an invite, and rejected the replay, expired and revoked links with 410. | Pending |
| Admin-created user and 72-hour set-password link | Portal tests verified the expiry timestamp, account block before setup, password validation, setup and rejection of reuse. | Pending |
| Open with approval and subsequent access | Portal tests verified the waiting page, blocked Forgejo login flag and rejected WebSocket handshake. Approval cleared the flag and added the team. | Pending across all three services |
| Open sign-up and switching back at runtime | Portal tests switched modes in the running process, gave open sign-ups immediate access and closed the assisted-only form again. | Pending |
| Disable, existing connection duration and enable | In the Cloud browser test, disabling a member from the portal blocked the next editor request and closed their existing Yjs sockets in 0.61 seconds. Re-enabling required a fresh session. The standalone revocation test measured 14.9 seconds with the same 15-second sweep. Forgejo rejected a disabled member’s existing PAT with 403. | Pending across all three services |
| Delete with keep or remove, plus audit | Portal tests verified the typed confirmation and audit record. A disposable Forgejo v15.0.12 instance verified preserving a private repository with an archive name collision, removing memberships, and purging a user and their personal repositories. | Pending on Forgejo 15 |
| Keep the last active admin | Portal tests rejected disable, demote and delete with HTTP 409, including when a dedicated bot was still an admin. | Pending |
| Member changes password and old password fails | Chromium followed the Account page link to Forgejo's native password form, changed the password, and verified the old password was rejected and the new one succeeded. | Pending via native settings form |
| TeXlyre backup push and import with a member PAT | TeXlyre 0.14.1 pushed a linked document to a private Forgejo 15 repository with a regular member PAT. A second commit added a file through the Forgejo API. The TeXlyre UI imported and displayed its contents. | Pending |
| Git clone over HTTPS with a member PAT | A regular Forgejo member’s repository-write and user-read PAT cloned a private repository from a local HTTPS reverse proxy. | Pending |
| 20 rapid failed sign-ins are throttled | The portal OAuth-start regression verified 429 after ten attempts. Traefik returned 429 for ten of 20 rapid native-login POSTs against a fixture backend. | Pending with actual failed password attempts |
| VM reboot, valid certificates and RustDesk Ready | Requires the approved VM test window. | Pending |
| Total new service memory stays within 200 MB idle | Portal container started as UID 1000 with a read-only root filesystem and writable named volume. Health returned 204. Process RSS was 70,660 KiB in the local container. The Cloud Docker aggregate included other work, so use before/after `free -h` and `docker stats --no-stream` on the VM. | Pending |

The portal regression suite passed 4 test groups. The existing TeXlyre suite passed 95 suites and 1,194 tests, with 4 suites and 16 tests skipped by its configuration. Forgejo v15.0.12 was built from its tagged source for local API and browser checks. Both Compose overlays rendered successfully against a representative stack. Chromium also verified the admin layout at 390 px.

## Codex Cloud setup

The official TeXlyre 0.14.1 image hit the Docker storage limit while registering the frontend layer. The browser checks served the released UI files extracted from that layer over the isolated HTTPS test proxy. The image index digest was `sha256:ee1021eb2b074b1c927d2186eab6ed9f5152bfe4481adb2e50abbcb17512dfe4`. The test used the real portal, Forgejo v15.0.12 and Yjs 0.1.1 with synthetic users and a disposable LevelDB. Tests used the editor's **Link Document** action to put its contents into the collaborative document. The backup test used a browser-local TeXlyre profile to unlock its encrypted Forgejo PAT.

## Deviations and remaining work

- Forgejo hosts the self-service password change form. The portal hosts display-name updates and links to the native form. Optional TOTP is available through Forgejo and was outside the local test scope.
- The portal audit covers its own sign-in exchanges, sign-ups and admin actions. Failed passwords entered into Forgejo are recorded by Forgejo and are available in its logs.
- The sync secret stays in the existing path. Rotation remains an operator procedure in the README. A web-triggered rotation would require authority to rewrite the host configuration and recreate containers.
- Deletion through the portal keeps organizations intact and respects Forgejo's ownership constraints. If Forgejo refuses account removal due to a sole-owned organization or a package, resolve ownership in Forgejo before retrying.
- The optional container status dashboard and automatic PAT creation are outside this implementation.
- Portal source publication to the owner's Forgejo, VM backups, staging, cutover and the deployed acceptance pass are deferred until the owner decides to deploy.
