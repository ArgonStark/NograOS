# ENS authority checker in the live image

Run `npm ci` and `npm run build` from `apps/mission-control` to build the checker from the reviewed JavaScript, HTML and locked packages. The ISO stage checks the three generated files against `dist-sha256.json`. It serves the checker at `/ens/?name=nograos.eth` through the local Mission Control server.

After an intentional source or dependency change, review the generated JavaScript, HTML and license notices and update the corresponding digests. Verify the full build from the repository root with a fresh destination directory:

```sh
python3 os/live/stage-web-dist.py . apps/mission-control/dist "$stage_directory"
python3 os/live/test-stage-web-dist.py
```
