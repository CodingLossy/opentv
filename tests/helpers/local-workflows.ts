import type { TestContext } from 'node:test';

export function isolateLocalWorkflows(t: TestContext) {
  const env = t.mock.property(process, 'env');
  env.env = {
    ...env.env,
    OPENTV_LOCAL_H3_WORKFLOW: '',
    OPENTV_LOCAL_H3_IMAGE_WORKFLOW: '',
    OPENTV_LOCAL_H3_IMAGE_EDIT_WORKFLOW: '',
  };
  return env.env;
}
