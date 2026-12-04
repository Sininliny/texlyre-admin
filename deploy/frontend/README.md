# TeXlyre frontend release

Frontend packaging is adapted from [TeXlyre infrastructure](https://github.com/TeXlyre/texlyre-infrastructure/tree/0dac77b9176b9e3f47a969a103b8866c8e1700c9/frontend). See the included AGPL license.

The frontend image workflow builds linux/amd64 on a `frontend-v*` Git tag or a manual dispatch. The run summary records the image digest. Set package visibility to public under the GitHub container package settings so the VM can pull without credentials. Runtime settings continue to come from `TEXLYRE_USERDATA`, `TEXLYRE_USERDATA_MOBILE`, `TEXLYRE_USERDATA_VARIANT`, `SERVICES` and the existing mounted Nginx configuration. Never include a credential or live settings file in the build context.

## Rollout and rollback

Use a separate release checkout, for example `/opt/texlyre-sso`, and keep the live Compose project in `/opt/texlyre`. Before rollout, have members with existing browser data export their TeXlyre accounts. Confirm the live Forgejo, portal and frontend service names, and verify that the published image is anonymously readable. The rollout command's default is `frontend-v0.14.10-sso.1`. An explicit tag can follow `apply`.

The script copies the live environment, Compose files, portal credentials and portal source into a protected backup. It keeps the enforced WebSocket settings in `managed.settings`, enables portal mode for both userdata variants, and removes the enforcement override from the active Compose stack. If the previous enforcement script supplies settings outside the existing userdata, export its complete settings object to `/opt/texlyre/enforce/managed-settings.json` before applying. That file can contain the existing restricted sync URL. Keep it on the VM. The script generates the 32-byte local key secret once and builds only the small portal on the VM.

From Windows PowerShell, substitute your key path and VM hostname. Use one pair of double quotes around the remote command.

```powershell
ssh -t -i KEY_PATH azureuser@VM_HOST "sudo bash /opt/texlyre-sso/deploy-sso.sh apply"
ssh -t -i KEY_PATH azureuser@VM_HOST "sudo bash /opt/texlyre-sso/deploy-sso.sh rollback"
```

Rollback restores the previous Compose configuration and portal image. Browser data is independent of the server rollout. The legacy frontend recognizes the earlier database layout, but a linked account has a new portal-derived password hash. Use the pre-rollout account export if you need to open that profile with its former password.
