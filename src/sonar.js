/** Minimal SonarQube Cloud Web API client: only the calls Swirl needs. */
export function createSonarClient({ url, organization, project, token }) {
  async function get(path, params) {
    const query = new URLSearchParams(params);
    const response = await fetch(`${url}${path}?${query}`, {
      headers: token ? { Authorization: `Basic ${Buffer.from(`${token}:`).toString("base64")}` } : {}
    });
    if (!response.ok) throw new Error(`SonarQube ${path} returned ${response.status}: ${(await response.text()).slice(0, 200)}`);
    return response.json();
  }

  return {
    /** Every open issue for the given rules, across all pages. */
    async openIssues(rules) {
      const issues = [];
      for (let page = 1; ; page += 1) {
        const body = await get("/api/issues/search", {
          organization,
          componentKeys: project,
          rules: rules.join(","),
          resolved: "false",
          ps: "500",
          p: String(page)
        });
        issues.push(...body.issues);
        if (issues.length >= body.paging.total || body.issues.length === 0) return issues;
      }
    },

    async qualityGate(params = {}) {
      const body = await get("/api/qualitygates/project_status", { projectKey: project, ...params });
      return body.projectStatus;
    }
  };
}
