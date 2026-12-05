# release-relay

Looks at [robertnisipeanu/idrive-apps](https://github.com/robertnisipeanu/idrive-apps)'s releases every 3 minutes
and starts a build job in a private repo when a new one is out, so a build made for each of his releases follows it
within minutes.

- `look` (`.github/workflows/look.yml`): one look (`relay.js look`), then the next one started. The environment
  `every-3-minutes` has a 3-minute wait timer, so each look waits 3 minutes without holding a runner.
- `restart` (`.github/workflows/restart.yml`): GitHub's timer, twice an hour: starts the looks again if they stopped.

Secrets: `RELAY_TOKEN` (a fine-grained token: the private repo's Actions read/write and Contents read only) and
`TARGET` (which repo, job and folder). Problems (the token refused or running out, looks coming too fast) open an issue
here.

Nothing to do by hand. To stop it: Actions > look > disable workflow (and restart).
