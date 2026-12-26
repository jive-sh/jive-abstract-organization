/**
 * Where each worker of a compute connector posts its result once, on the organization's own server, with the one-time
 * secret made for that worker: `computeFunctions(...).workerReport` serves it, and the deploy sets the connector's
 * `WORKER_REPORT_URL` to it. Jive's server served DigitalOcean's at the same path.
 */
export const workerReportPath = (system: string) => `/connectors/compute/${system}/worker-report`;

/** The provider kind of a compute connector (`jive-abstract-connector-compute`). */
export const COMPUTE_PROVIDER = "compute";
