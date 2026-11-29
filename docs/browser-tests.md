# Browser tests

Orrery uses `@playwright/test` for browser selection, test lifetimes, sharding,
timings and reports. Existing numerical and lifecycle assertion helpers remain
the source of the checks. Stateful recovery sequences stay in one test; named
steps expose their timings without changing the state being exercised.

## Choose a test scope

```sh
npm ci
npx playwright install chrome firefox webkit
npm run test:pr       # build, fast Node tests, Chromium core + all-engine smoke
npm run test:unified  # fresh public build + just two clean-checkout smoke cases
npm test             # complete build/Node/browser suite, including historical data and independent Three oracles
```

`npm run test:browser` retains the complete native suite by default. After a
production build, select additional groups explicitly:

```sh
ORRERY_TEST_MODE=pr ORRERY_TEST_GROUPS=core,ui npx playwright test
ORRERY_TEST_GROUPS=core,graphics,data npx playwright test
ORRERY_TEST_GROUPS=full node scripts/ci-shard.cjs webkit 1/5   # writes .context/shard-tests.txt
ORRERY_TEST_GROUPS=full npx playwright test --project=webkit --test-list=.context/shard-tests.txt
npx playwright test --list
npx playwright show-report .context/playwright-report
```

The core selection has **44 executions**: 39 Chromium production/functional
checks, one Chromium-only scheduling check, and two public-renderer smoke cases
each in Firefox and WebKit. CI's separate clean-checkout job adds two more, for
**46**. Routine CI's all-groups selection has **60 executions**, plus the two
independent clean-checkout cases. Follow-up pushes to ready PRs and master
pushes use this budget; narrower affected groups select fewer Chromium cases.
Becoming ready selects the complete suite; drafts use Chromium core checks.
The complete browser selection retains **166 executions** (or **168** including
the separate clean-checkout job).
The old 33-case standalone repeat is replaced by two independent smoke cases.

| Group | Coverage |
| --- | --- |
| `core` | Chromium public assets/layout/lazy loading, two representative production scenes and lifecycle recovery, indexed data loading/recovery/frame commits, renderer switching, Three entry/data/recovery/lifecycle, unified scheduling |
| Smoke (always selected) | Both public renderers in every selected engine: startup, real keyboard control, small verified indexed catalogue, DPR, graphics-context recovery, reverse playback and reload |
| `ui` | Public responsive/keyboard/loading states, unified rendering/readouts/options/DPR/texture tests, renderer switching, Chromium typography |
| `graphics` | Production GPU/rendering/DPR/benchmark-frame suites, full 74-scene/recovery checks, Three scenes and independent numerical/pixel checks, graphics recovery, scheduling and benchmark CLI checks |
| `data` | Catalogue transport/commit/recovery, both renderer data paths and relevant loading/switching behavior; catalogue benchmarks are extended |
| `build` | Public root/retired payloads/configured promotion, real CLI and ordinary-clone provenance checks |
| `dev` | Real watch/HMR/development entry points, including configured catalogues, and runner failure diagnostics |
| `extended` | Full scene matrices, GPU numerical sweeps, benchmark frame/CLI/catalogue suites and ordinary-clone benchmark/HMR provenance; excluded from routine PR mode |
| `full` | Every retained native case plus the smoke/compact scene checks in all applicable engines |

Use `BROWSERS=chromium` for an explicit local engine subset. Standalone always
uses Chrome independently of this variable. No group changes assertion tolerances
or adds retries. Full-size numerical/scale checks remain intact in the extended
suite; everyday public-entry smoke uses a small, hash-valid indexed fixture.
Pure numerical Node tests still cover every code change; readiness can reuse
their passing result for the exact tested revision.

`ORRERY_TEST_MODE=pr` applies the routine budget: Chromium runs core plus selected
groups, Firefox/WebKit run public smoke only, and `@extended` cases are omitted.
The default mode is `full`, preserving exhaustive local `npm test` and
`npm run test:browser` behavior. Group selection and execution mode are separate:
`ORRERY_TEST_GROUPS=full ORRERY_TEST_MODE=pr` runs every routine group, not the
exhaustive matrix. No test or assertion is deleted.

Every shard of a sharded run is required for complete coverage. The worker count
is one: these tests exercise substantial WebGL workloads, with CPU software
rendering on CI. Separate machines supply parallelism. Native Playwright contexts
are closed at the end of every case; output directories are unique per case,
project and retry. Failed assertions fail the job; automatic retries are disabled.

Options controls, display resolution and texture recovery are independent cases
with separate timeout budgets. Stateful transitions inside each case remain
together. This avoids consuming one case's timeout across three unrelated pages.

Failure traces retain actions, sources and attachments. Continuous screencasts
and per-action DOM snapshots are disabled because they add substantial overhead
to software-rendered WebGL tests; failure screenshots and explicit visual checks
are still retained. Use `npx playwright test --project=webkit --grep 'texture recovery'
--trace on` to record a full visual trace for a targeted investigation.

## Coverage ownership

| Project | Checks |
| --- | --- |
| `chromium`, `firefox`, `webkit` | Actual promoted root/nested deployment, removed preview entry, absence of retired payloads, missing chunks/lazy assets, default indexed Three.js startup, direct Pixi startup and retained switching, raw App lifecycle and scene/recovery checks, current production GPU/rendering/options/DPR/benchmark-frame checks, catalogue loading/lifecycle/frame-commit recovery, Three scenes/numerics/entry/camera/recovery, and in-page renderer switching with retained data, faults, views, options and resource checks |
| `chromium-only` | Current production scheduling, typography and benchmark CLI checks; promoted and configured catalogue development commands; catalogue benchmark completion for Pixi and Three; Three configured development/HMR; ordinary-clone benchmark provenance; runner failure/cleanup diagnostics |
| Standalone configuration | Two public-renderer smoke checks against a fresh promoted build, without prepared browser fixtures |

The browser projects retain strict orbital/pixel assertions, WebGL2 preflight,
explicit 100k whole-file oracles, indexed fixtures, reload/error/recovery/disposal
scenarios and viewport/DPR cases. Public default-entry checks intercept the actual
compiled producer URL with hash-valid deterministic fixtures; live catalogue
verification records its observed pin and coverage separately. The
Chromium GPU case also exercises WebGL1. CLI benchmark checks run in Chromium
because the benchmark command itself uses Chromium; browser frame contracts
remain covered in all three engines. Scheduling and typography also retain their
original Chromium scope, without repeating identical work in Firefox/WebKit jobs.

Individual `node tests/<suite>.cjs` commands remain available for existing local
diagnostics. The default and standalone npm commands use the native test runner.

## Builds and CI

The planner reads the real PR merge-base diff or push range, including both
sides of renames and deleted paths. It never relies on a remembered label:

- CSS/fonts/public HTML and unified HUD/options changes add `ui`.
- Options control CSS (`src/css/lil-gui.css`) also selects graphics/UI checks.
- Public entry/routing changes and removed compatibility assets add UI/build/development and build integrations.
- Catalogue implementation/profiles/data changes add `data,build` and build integrations.
- Other existing JS/renderer changes add `graphics,ui,data`.
- Benchmark changes add graphics/build/development and build integrations.
- Unknown files, dependency/lockfile, tests, CI and build configuration/scripts
  select all groups within the routine budget, as does an unavailable or
  untrustworthy Git range. This path selection applies to follow-up ready PR
  updates, master pushes and explicit local routine runs.
- Explicit documentation-only changes skip expensive jobs; the aggregate `CI`
  check still verifies that only planned jobs were skipped.
- Draft PR creation, new commits and reopening run Chromium core checks, with
  fast Node checks, clean-checkout smoke and path-selected build integrations.
- Marking a PR ready (or opening it ready) runs the full suite. Subsequent
  commits and reopening while ready use path-selected routine checks.
  Returning to draft restores the fast budget on the next push or reopening.
- Pushes to master use the routine affected-group budget. Scheduled nightly and
  manually dispatched runs always select full mode and all groups.

Configured catalogue HMR belongs to `dev`, not the browser `data` group. Entry,
build/configuration and unknown changes still select it; catalogue-only changes
retain browser transport/commit tests and Node/CLI integrations. The complete HMR
matrix also runs nightly/manual.

Fast Node validation, artifact production, conditional build/CLI integrations,
and clean-checkout smoke run in separate checkouts. Build tests may mutate their
own `dist` without delaying or altering the browser artifact. The artifact job
builds only fixture variants needed by the selected groups; the core reuses raw
App scene/recovery, historical asset-boundary, lazy probe, catalogue, Three and
unified scheduling fixtures, omitting GPU/benchmark fixtures. Routine UI/graphics
selections add the
initialization fixture; exhaustive selections prepare all variants. Each variant
is built once and copied privately by tests.

`ORRERY_PREBUILT_FIXTURES` selects the prepared fixture directory. Its manifest
checks source identity (including provisioning scripts, catalogue profiles and
the test-owned independent Three reference files)
and asset hashes; missing, stale, corrupt or wrong-variant
fixtures fail without falling back to a local compilation. Writable copies are
made in each test's output directory. When readiness reuses an earlier build,
fixture preparation verifies its source fingerprint and every retained file
before compiling only missing variants. Fixture production entries intentionally
differ from the public lazy preview, which has its own deployment tests.

HMR, build-isolation and ordinary-clone provenance tests keep their real builds.
The ordinary-clone test clears prepared-fixture configuration and confirms
generated test output does not dirty the source checkout. Fixture builds and
Playwright reports are ignored by Git in ordinary clones too.

## Workflow gates and runtime budget

Readiness events, nightly and manual runs use four Chromium, three Firefox and five
WebKit shards plus one Chromium-only job. Every native test is retained; the
partition tests verify through Playwright's own discovery that each appears in
exactly one shard, with no empty jobs. Follow-up ready PR updates and master pushes use three Chromium shards,
Firefox/WebKit smoke and one Chromium-only job. Drafts use three Chromium core
shards and Chromium-only, with no Firefox/WebKit jobs. The independent clean-checkout job retains its
two cases in every code budget, either executed here or verified in the reused run.

Draft and routine PR updates share a concurrency group: a newer update cancels
outdated checks in that group. The full readiness run has its own group, so a
follow-up fixup cannot cancel it and leave full verification unfinished. Marking
ready requires full coverage, reusing compatible draft/routine checks and running
only the missing browser cases and build integrations.
Repeated readiness events supersede the previous readiness run. Returning to
draft alone does not trigger or cancel a run.

The planner looks for a self-contained earlier run of the same workflow,
repository and PR, with the exact checkout/merge SHA, head SHA and base SHA.
Its versioned receipt must describe the expected complete draft, routine or
full matrix and match the API's run attempt and head SHA. Only completed,
successful runs are reusable. If draft checks are still running, readiness
starts its normal full run; it never depends on work a fixup could cancel.
A run that
itself reused coverage is not a source: the planner searches further back so
that artifacts and results always have one directly checked owner.

For a compatible draft/routine source, readiness reuses Node checks, the two
standalone cases, the public site build and existing fixture variants. It runs
build integrations if the source omitted them. Each browser excludes precisely
the source's selection; extended cases and previously unselected engines remain.
The source and additional selections are disjoint and together cover all 166
native executions plus the two standalone cases. A successful self-contained
full source requires only verification of the reused results.

The source build must succeed before its artifacts are downloaded. Downloads
pin artifact IDs; the artifact upload time must follow the selected attempt's
plan receipt, preventing reuse of artifacts left by an earlier attempt. Every
expected source report must be present and unexpired. Source reports receive
distinct filenames before native Playwright merging, retaining both selections.
Their IDs are pinned during planning, so the report job includes them even when
additional checks or source revalidation fail. A missing download fails the
report job rather than silently omitting coverage. When all coverage is reused,
the plan summary links to the source run page and identifies its
**Artifacts → browser-test-report** download.

Missing, expired, incompatible or corrupt receipts are skipped. Planning also
requires every artifact needed by the selected source, including the shorter-lived
public build for partial coverage. If no usable source remains, run full coverage.
Partial reruns without a new plan receipt are also skipped immediately.
API errors or lookup timeouts during planning fall back to full coverage with a
diagnostic. Once jobs rely on the selected source, a changed
attempt, missing artifact or timeout fails verification; it never silently
becomes passing coverage or launches duplicate checks. The final gate rechecks
the source attempt after reading its successful CI job. Recover by rerunning
the readiness workflow with **all jobs**, so planning can select fresh evidence.
There is no polling. Each API client has a two-minute elapsed-time budget shared
by its requests, pagination and receipt downloads; each command receives at
most the remaining time. Planning, source validation and the final gate have
five-minute job limits. The final gate checks local results before making its
source request, so an already-red run fails promptly.

Draft/routine supersession and the protected readiness group remain unchanged.
Completed source runs cannot be cancelled by a subsequent fixup. Reuse is
evidence for the recorded source revision and
its test environment; it does not promise identical floating Chrome/system
package versions across hosted runs. Nightly/manual runs do not reuse coverage.

A green draft check means only the draft budget passed. The full readiness run
verifies its original revision; later fixup revisions receive affected-group
coverage, not another exhaustive pass. A full and routine run can overlap.
Nightly/manual runs retain exhaustive coverage, including browser combinations
omitted by the routine budget.

### Shard assignment by recorded duration

Playwright's native `--shard` divides the file order into equal case counts.
`browser.spec.cjs` sorts first and holds nearly every expensive case, while
`switching.spec.cjs` holds 22 cases of a few seconds each. Across the 14
successful full runs of 23–29 November 2026 the slowest shard therefore carried
1.9× (Chromium), 2.0× (Firefox) and 2.1× (WebKit) the mean test time of its
engine, and that one shard decided when the `CI` check finished.

Each browser job now runs `node scripts/ci-shard.cjs <project> <n/total>`
before its tests. The script

1. lists the cases selected for that job with `playwright test --list`, under
   the same groups, mode and reused-coverage environment as the run itself;
2. assigns them to the engine's jobs, longest recorded duration first into the
   lightest job, with name and job number breaking ties, so every job derives
   the identical partition on its own;
3. writes its share to `.context/shard-tests.txt` for `--test-list`; and
4. asks Playwright to resolve that file and fails unless it yields exactly the
   assigned cases. A title Playwright could not match can therefore not leave a
   test out of a green job.

The job counts are unchanged. Durations come from `tests/shard-timings.json`,
the median passing duration of each case per engine over the hosted runs named
in its `sources` (run, revision, runner environment). A case without a recorded
duration, such as a new or renamed test, is still assigned. It takes the same
case's duration in another engine or, failing that, the 90th percentile of its
engine, so its job is lighter than predicted rather than the slowest one. A
missing or damaged timing file likewise assigns every case from a default
estimate and reports the problem; it never removes a test.

The report job compares the prediction with the run: predicted and observed
seconds per shard, slowest over mean, cases without a recorded duration, and
selected cases with no or more than one result. It appears in the run summary
and as `shard-report.json` in the `shard-timings` artifact. It is evidence, not
a gate: one run above 1.25 is noise, and the row is only marked. When runs keep
being marked, or cases are listed as unmeasured, refresh the recorded durations
from one or more successful full runs (nightly, manual or readiness) on the
current suite:

```sh
npm run test:rebalance -- <run id> [<run id>...]
```

This downloads those runs' blob reports with `gh`, rewrites
`tests/shard-timings.json`, drops recorded cases that no longer exist and lists
current cases that remain unmeasured. It refuses runs that measure fewer of the
current cases than the file already does (a routine, draft or failed run), so a
partial run cannot replace known durations with estimates. Commit the result. `ci-shards.test.cjs`
fails when the committed file is invalid or predicts a shard more than 1.25×
its engine's mean; the latter means a single case has outgrown its shard and
should be split. Renaming or adding a case needs no timing edit: it runs with
an estimate and is listed as unmeasured until the next refresh.

The durations committed with this change were recorded on `ubuntu-26.04`
runners, before browser jobs were pinned to `ubuntu-24.04`. Balance depends on
relative durations, but the pinned image has not confirmed it yet: the hosted
effect of this assignment is unmeasured until successful full runs exist on the
pinned image. Simulated on recorded reports (assigning from one nightly,
scoring against another), slowest over mean was 1.03–1.07 per engine.

The earlier 3/2/4 → 4/3/5 job-count change was justified by replaying recorded
durations through native assignments; its projected saving was never measured
on hosted runs and is superseded by this section.

Pages browser jobs install through `.github/actions/browser-setup`. All browser
jobs, including comet-directory acceptance, pin `ubuntu-24.04` rather than following
`ubuntu-latest`. A failed Ubuntu26 runner fetched only Microsoft apt indexes,
leaving the Ubuntu browser dependencies unavailable; another runner on the same
image succeeded. The pin contains that image-transition risk, not a Playwright
compatibility issue or a demonstrated permanent infrastructure fix. Hosted
runners take their Ubuntu mirror from `/etc/apt/apt-mirrors.txt`, and both the
EC2 and Azure mirrors have served packages at about 100 kB/s; five of 77 runs
had a job killed by its 20-minute timeout mid-download. The action caches the
downloaded `.deb` files per runner image, browser and Playwright version, and
copies them into apt's own archive directory before installing. apt still
picks every version from freshly updated indexes and downloads only what is
missing, so the installed system, Chrome and Mesa are unchanged.

The cache helps only on a hit; a miss downloads from the mirror as before. The
first shard of each browser saves a new entry when there is no exact one, which
happens when the runner image or Playwright version changes. Entries saved by
master pushes, the nightly and manual runs on master serve every branch and PR,
and the nightly keeps them from expiring. A PR run's entry serves only that PR
and never carries over to master, so master starts empty after a key change.

The aggregate `CI` check requires every selected job, including the reused source
gate when applicable, to succeed. A missing,
failed, cancelled or unexpectedly skipped job fails that gate. Deployment waits
for it and the site artifact. Pushes to master and explicit manual deployment
can publish; the nightly run only verifies. PR updates cancel obsolete work for
that PR; production runs retain their queue. Documentation changes do not launch
a deployment.

Each browser job uploads a unique blob report, JSON evidence, screenshots and
failure traces. HTML is generated once centrally in CI. The report job merges
available reports even after test failure;
it is diagnostic rather than a replacement for the test/deployment gate.

Nightly failures still require triage.
New tests should identify the unique regression boundary they cover; large
parameter matrices belong in the relevant extended group. Inspect native step
and job durations when any new case exceeds roughly 30 seconds. Keep stateful
recovery sequences together, and split independent checks before adding shards.

## Deterministic buffering regression

The speed-eight diagnostic owns application frame timestamps while the next
catalogue chunk is held. It first commits a valid intermediate date, crosses the
missing-data boundary, then checks exact date/count and rendered readout retention
over several frames. Releasing the chunk restores automatic scheduling and
checks recovery/FPS. Comparing against the date before playback started was
incorrect: valid frames can advance before buffering begins. This case stays in
routine data/graphics selections on Chromium and in all three engines on readiness events and nightly.
