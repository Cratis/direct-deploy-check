# Cratis Direct deploy check

A GitHub Action that goes **first in a deploy job**. It asks Cratis Direct whether the deploy may proceed. While the environment is frozen it fails the job within seconds, with the reason in the log, and it never passes unless Direct explicitly says `pass`.

This directory is self-contained (no dependency on the Direct solution) so it can be published as its own repository.

## Usage

```yaml
jobs:
  deploy-production:
    needs: release
    runs-on: my-runner   # your own runner label
    environment: production
    permissions:
      id-token: write   # required: Direct verifies the job with its OIDC token
      contents: read
    steps:
      - uses: cratis/direct-deploy-check@v2
        with:
          direct-url: https://direct.example.com
          environment: production   # the name used in `environment:` above
      - run: ./deploy.sh
```

`permissions: id-token: write` is mandatory. Without it the step fails with "No OIDC token available".

The action runs on Node 24. A self-hosted runner must be version 2.327.1 or later. On an older runner, stay on `v1`.

## Inputs

| Input | Required | Default | Meaning |
| --- | --- | --- | --- |
| `direct-url` | yes | | Base URL of Direct (https; http only for localhost). |
| `environment` | yes | | Environment this job deploys to, as named in the job's `environment:`. |
| `audience` | no | origin of `direct-url` | OIDC token audience. |
| `max-wait-seconds` | no | `1800` | How long to retry while Direct is unreachable before failing. |
| `wait-minutes` | no | `0` | Poll up to this long while the verdict is `wait`; `0` fails fast. |

## Outputs

| Output | Meaning |
| --- | --- |
| `verdict` | `pass` or `wait`. |
| `held-deploy-id` | Id of the held deploy Direct recorded for `wait`, empty otherwise. |

## Behavior

- **pass:** the step succeeds.
- **wait:** logs the reason and `until`, writes a job summary, fails fast. Direct re-runs the held job when the freeze lifts.
- **Direct unreachable, 5xx, 429 or timeout:** retries with backoff (5s doubling to 60s) for up to `max-wait-seconds`, then fails: "Couldn't reach Direct. Not deploying."
- **Any other response** (401, 403, 404, 409, unknown verdict, malformed body): fails immediately. Only a well-formed `pass` succeeds.
- The OIDC token is masked and never logged. Text from Direct is stripped of newlines and workflow-command prefixes before logging.

## HTTP contract

`POST {direct-url}/api/gates/deploy-verdict` with `Authorization: Bearer <OIDC JWT>` and JSON
`{ environment, repository, workflow, run, runAttempt, commit, ref }`. The product is resolved by Direct from the pipeline trust binding, and the environment is the one in the token's `environment` claim: the job must declare `environment:` and `environment` must name that same environment. A job without `environment:`, or one that asks about another environment, is refused with `400` and never passes. If Direct cannot confirm that deploys are open, the answer is `wait`. Response `200`: `{ verdict: "pass" | "wait", reason, until, freezeId, heldDeployId }`.

## Development

No build step: `index.js` is committed and runs on Node 24 with no dependencies.

```bash
node --test test/index.test.js test/package.test.js
```
