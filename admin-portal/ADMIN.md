# TeXlyre Accounts admin guide

Open `https://auth.<BASE_DOMAIN>/`, choose **Continue with Forgejo**, and sign in with your Forgejo administrator account.

- **Add a member.** Under **Admin → Users**, choose **Create a user**, enter their details, then copy and privately send the set-password link. The link expires in 72 hours. Reissue it from the user's row if needed.
- **Invite a group.** Under **Invites**, select an expiry and choose **Create reusable invite link**. Copy the link to share with your group. Each person chooses their own username and password and gets a member account. Use the invitation reference to revoke the link from the list at any time before it expires. Accounts already created keep their access.
- **Invite one person.** Under **Invites → Create a one-time invitation**, choose a role and optionally set their username. The list shows who used the link. The default expiry for both invitation types is seven days.
- **Open or close registration.** Under **Settings → Public registration**, select **Closed**, **Open with approval**, or **Open without approval**, then save. Valid invitations still work while public registration is closed. Approve or reject pending users under **Users**.
- **Manage existing members.** Use **Disable** to revoke access and **Enable** to restore it. A re-enabled member signs in again. Use **Create reset link** when a member forgets their password. For deletion, type the username and choose whether to transfer their repositories to the private archive organization or purge their account, personal repositories and other owned data. The account is disabled during deletion. If an ownership rule interrupts deletion, resolve the ownership in Forgejo before retrying.
- **Update your own account.** Under **Account**, edit your display name or open Forgejo's password change screen. The page also explains how to set up TeXlyre backup with a Forgejo token. Use **Sign out** in TeXlyre or the portal to end the editor, portal and browser Forgejo sessions. Signing out within Forgejo alone leaves the portal and editor sessions active.
- **Review activity.** **Audit log** shows portal sign-ups, sign-in exchanges and admin actions from the last 180 days. Forgejo records failed password attempts in its server log.

## Community project sharing

- New projects start private. In **Share Project**, enable links, choose **Can edit**, **Can read** or **Can comment**, set a lifetime from 1 to 90 days and copy the link. Recipients sign in with their community account. A commenter can read files and add project discussion posts. A reader can read files and discussion. Editors can use the full editor and participate in discussion.
- Owners can show or delete each link later. Turning sharing off pauses all links and access granted through them. Turning it back on resumes links that still exist and have yet to expire. Deleting a link removes its access. If someone joined through several links, they keep the highest role still available to them.
- Existing project IDs continue to work under the legacy sharing rules until migrated. Under **Admin → Project access**, verify the existing project owner, enter the project ID from the old URL and assign their Forgejo username. The project keeps its original data and ID. The owner shares it again using permissioned links.
- TeXlyre’s user menu has separate entries for **Account & password**, **Community administration**, Forgejo and **Browser data**. Browser backups and removal affect local data. Project roles, share grants and discussions live in the portal database. The TeXlyre editor keeps project contents in browser storage and uses the existing Yjs service to synchronize them.

## Backup, upgrade and rollback

- **Backup.** Pause the portal, then export its named volume with SQLite's database and journal files together. Keep the existing Forgejo and Yjs volume backups and copies of `.env`, Compose files and credentials in root-protected storage. Restart the portal after the export.
- **Upgrade.** Back up first. In `/opt/texlyre`, update the portal source and check `docker compose config --quiet`. Run `docker compose up -d --build account-portal`, verify the health check and repeat the editor sign-in, Yjs and Forgejo token checks.
- **Rollback.** Restore the saved `COMPOSE_FILE` line and original `.env` and router configuration as applicable, inspect the effective configuration, then run `docker compose up -d --remove-orphans`. The previous basic-auth gate returns and the volumes stay in place. Accounts, password changes and repository actions already performed in Forgejo remain in effect. Use the separate volume backup only for a coordinated data restore.

## Editor single sign-on

- The editor account menu links to **Account**, **Forgejo** and, for administrators, **Admin**. The first time an existing browser profile connects, its owner may link the local account with its former password or start fresh. The profile's project links stay the same. Guest projects can be moved explicitly during linking.
- Store and back up `/opt/texlyre/portal-credentials/local-key-secret` with the other credentials. Keep it at 32 random bytes, owned by root with group 1000 and mode 0440. Rotating it changes the browser encryption key for every user. Members then need to enter their token values again.
- The editor remains usable offline until the last verified portal session expires. After an offline reload, encrypted tokens become available again when the editor reconnects and retrieves the key.
