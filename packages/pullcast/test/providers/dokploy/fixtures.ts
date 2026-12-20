// Responses recorded from Dokploy v0.31.4 on the-keep during the contract run (ids replaced, values trimmed to shape).

export const projectAll = [
  {
    projectId: "proj-prod",
    name: "website",
    description: "",
    createdAt: "2026-11-02T10:00:00.000Z",
    organizationId: "org-1",
    env: "",
    environments: [
      {
        name: "production",
        environmentId: "env-prod",
        isDefault: true,
        applications: [{ applicationId: "app-site", name: "website", applicationStatus: "done" }],
        mariadb: [],
        mongo: [],
        mysql: [],
        postgres: [],
        redis: [],
        compose: [{ composeId: "compose-1", name: "stack", composeStatus: "done" }],
        libsql: [],
      },
    ],
    projectTags: [],
  },
]

export const projectOne = {
  projectId: "proj-pc",
  name: "pullcast-contract",
  description: "",
  createdAt: "2026-12-19T09:00:00.000Z",
  organizationId: "org-1",
  env: "",
  environments: [
    {
      environmentId: "env-pc",
      name: "production",
      description: "",
      createdAt: "2026-12-19T09:00:00.000Z",
      env: "",
      projectId: "proj-pc",
      isDefault: true,
      applications: [
        { applicationId: "app-1", name: "pc-ctrct1-42-pr7-web", appName: "pc-ctrct1-42-pr7-web-x1y2z3" },
        { applicationId: "app-2", name: "website-staging", appName: "website-staging-a1b2c3" },
      ],
      compose: [],
      libsql: [],
      mariadb: [],
      mongo: [],
      mysql: [],
      postgres: [],
      redis: [],
    },
  ],
  projectTags: [],
}

const domain = {
  domainId: "dom-1",
  host: "www.example.test",
  https: true,
  port: 3000,
  customEntrypoint: null,
  path: "/",
  serviceName: null,
  domainType: "application",
  uniqueConfigKey: 1,
  createdAt: "2026-11-02T10:00:00.000Z",
  composeId: null,
  customCertResolver: null,
  applicationId: "app-site",
  previewDeploymentId: null,
  certificateType: "letsencrypt",
  internalPath: "/",
  stripPath: false,
  middlewares: [],
  forwardAuthEnabled: false,
  enabled: true,
}

export const domainByApplicationId = [
  { ...domain, application: { applicationId: "app-site", appName: "website-abcdef", name: "website" } },
]

export const domainByComposeId = [
  {
    ...domain,
    domainId: "dom-2",
    host: "stack.example.test",
    serviceName: "web",
    domainType: "compose",
    composeId: "compose-1",
    applicationId: null,
    compose: { composeId: "compose-1", appName: "stack-abcdef", name: "stack" },
  },
]

export const containersByAppNameMatch = [
  { containerId: "c-new", name: "web-x1y2z3.1.task2", state: "running", status: "Up 19 hours (healthy)" },
  { containerId: "c-plain", name: "web-x1y2z3.1.task1", state: "running", status: "Up 2 minutes" },
]

export const notFound = {
  message: "Service not found",
  code: "NOT_FOUND",
  data: { code: "NOT_FOUND", httpStatus: 404, path: "deployment.all", zodError: null },
}
