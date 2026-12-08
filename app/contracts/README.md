# Frontend API contracts

`metadata-1.1.0.schema.json` is the existing versioned metadata contract.
`timeseries.schema.json` contains request, result, acceptance, status, and error
models exported from the backend OpenAPI document, including referenced geometry,
transform, and smoothing definitions. `skope-api.revision` pins the full commit
of `openskope/skope-api`. The generated schema and TypeScript identify that
commit in their provenance.

From the UI repository, use a local API checkout containing the pinned commit:

```sh
make update-api-contract
make check-api-contract
```

Both targets default to `../skope-api`. Set `SKOPE_API_CHECKOUT=/path/to/skope-api`
to use another checkout. They build the API image from a Git archive of the pin,
export FastAPI's OpenAPI document, and generate the UI contract in Docker.
To upgrade the contract, change the pin first and review the regenerated diff.

CI fetches the pinned commit and compares both generated files with the checkout.
The API request model and the UI's runtime request parser read the same acceptance
cases from `tests/fixtures/geometry-contract.json`. The separate saved-analysis
tests cover the UI's single-study-feature import rule. `make test` runs the UI
tests and type checks using the local contract snapshot.

Response types describe the wire contract. Request validation and response checks
in the API client remain responsible for runtime validation.

## Saved analyses

`skope-request.json` files retain their existing raw extraction-request format.
There is no new envelope or schema-version field. Legacy files that omit analysis
options receive mean, no transform, and the original unsmoothed series; explicit
invalid options are rejected.

Imports validate JSON structure against the backend snapshot, then check the
frontend's single point/polygon restriction, closed polygon rings, calendar and
range ordering, unique series names, centered-window parity, dataset/variable
availability, time coverage, and dataset-specific window sizes. Invalid or
superseded imports leave active stores and persisted study areas untouched.
Backend checks remain authoritative for polygon validity, intersection, limits,
and whether a transform can be computed from the available values.
