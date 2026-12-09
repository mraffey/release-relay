# release-relay

Looks at [robertnisipeanu/idrive-apps](https://github.com/robertnisipeanu/idrive-apps)'s releases every 3 minutes
and starts a build job in a private repo when a new one is out, so a build made for each of his releases follows it
within minutes.

- `look` (`.github/workflows/look.yml`): one look (`relay.js look`), then the next one started. The environment
  `every-3-minutes` has a 3-minute wait timer, so each look waits 3 minutes without holding a runner.
- `guard` (`.github/workflows/guard.yml`): every 30 minutes, the same way: starts the looks again if they stopped. The
  looks start it again if it stopped.
- `restart` (`.github/workflows/restart.yml`): GitHub's own timer, whenever it runs: starts both again if they stopped,
  and checks the token may still start the build (asked on a branch that is not there, so nothing starts: GitHub
  answers 403 without the permission, 422 with it).

Secrets: `RELAY_TOKEN` (a fine-grained token: the private repo's Actions read/write and Contents read only) and
`TARGET` (which repo, job and folder). Problems (the token refused, not allowed to start the build or running out;
looks coming too fast, or not running for hours) open an issue here.

Nothing to do by hand. To stop it: Actions > disable the workflows look, guard and restart.
