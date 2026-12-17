const basicAuth = (token) => "Basic " + Buffer.from(token + ":").toString("base64");

/** Minimal SonarQube Cloud Web API client: only the calls Swirl needs. */
export function createSonarClient({ url, organization, project, token }) {
  async function get(path, params) {
    const query = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null));
    const response = await fetch(`${url}${path}?${query}`, {
      headers: token ? { Authorization: basicAuth(token) } : {}
    });
    if (!response.ok) throw new Error(`SonarQube ${path} returned ${response.status}: ${(await response.text()).slice(0, 200)}`);
    return response.json();
  }

  async function allIssues(params) {
    const issues = [];
    for (let page = 1; ; page += 1) {
      const body = await get("/api/issues/search", { organization, componentKeys: project, resolved: "false", ps: "500", p: String(page), ...params });
      issues.push(...body.issues);
      if (issues.length >= body.paging.total || body.issues.length === 0) return issues;
    }
  }

  return {
    /** Every open issue for the given rules on the main branch, across all pages. */
    openIssues(rules) {
      return allIssues({ rules: rules.join(",") });
    },

    /** Every open issue on an analysed branch (all rules). */
    branchIssues(branch) {
      return allIssues({ branch });
    },

    async qualityGate(params = {}) {
      const body = await get("/api/qualitygates/project_status", { projectKey: project, ...params });
      return body.projectStatus;
    },

    async ceTask(id) {
      const body = await get("/api/ce/task", { id });
      return body.task;
    }
  };
}
