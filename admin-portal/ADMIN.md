# TeXlyre Accounts admin guide

Open `https://auth.<BASE_DOMAIN>/`, choose **Continue with Forgejo**, and sign in with your Forgejo administrator account.

- **Add a member.** Under **Admin → Users**, choose **Create a user**, enter their details, then copy and privately send the set-password link. The link expires in 72 hours. Reissue it from the user's row if needed.
- **Invite someone.** Under **Invites**, choose a role, optionally fill in their username, and send the generated link. The default expiry is seven days. The list shows who used an invite and lets you revoke an unused one.
- **Open or close registration.** Under **Settings**, choose **Assisted only**, **Open with approval**, or **Open**. New sign-ups follow the current setting immediately. Approve or reject pending users under **Users**.
- **Manage existing members.** Use **Disable** to revoke access and **Enable** to restore it. A re-enabled member signs in again. Use **Create reset link** when a member forgets their password. For deletion, type the username and choose whether to transfer their repositories to the private archive organization or purge their account, personal repositories and other owned data. The account is disabled during deletion. If an ownership rule interrupts deletion, resolve the ownership in Forgejo before retrying.
- **Update your own account.** Under **Account**, edit your display name or open Forgejo's password change screen. The page also explains how to set up TeXlyre backup with a Forgejo token. Use **Sign out** in TeXlyre or the portal to end the editor, portal and browser Forgejo sessions. Signing out within Forgejo alone leaves the portal and editor sessions active.
- **Review activity.** **Audit log** shows portal sign-ups, sign-in exchanges and admin actions from the last 180 days. Forgejo records failed password attempts in its server log.

## Backup, upgrade and rollback

- **Backup.** Pause the portal, then export its named volume with SQLite's database and journal files together. Keep the existing Forgejo and Yjs volume backups and copies of `.env`, Compose files and credentials in root-protected storage. Restart the portal after the export.
- **Upgrade.** Back up first. In `/opt/texlyre`, update the portal source and check `docker compose config --quiet`. Run `docker compose up -d --build account-portal`, verify the health check and repeat the editor sign-in, Yjs and Forgejo token checks.
- **Rollback.** Restore the saved `COMPOSE_FILE` line and original `.env` and router configuration as applicable, inspect the effective configuration, then run `docker compose up -d --remove-orphans`. The previous basic-auth gate returns and the volumes stay in place. Accounts, password changes and repository actions already performed in Forgejo remain in effect. Use the separate volume backup only for a coordinated data restore.

## Editor single sign-on

- The editor account menu links to **Account**, **Forgejo** and, for administrators, **Admin**. The first time an existing browser profile connects, its owner may link the local account with its former password or start fresh. The profile's project links stay the same. Guest projects can be moved explicitly during linking.
- Store and back up `/opt/texlyre/portal-credentials/local-key-secret` with the other credentials. Keep it at 32 random bytes, owned by root with group 1000 and mode 0440. Rotating it changes the browser encryption key for every user. Members then need to enter their token values again.
- The editor remains usable offline until the last verified portal session expires. After an offline reload, encrypted tokens become available again when the editor reconnects and retrieves the key.
