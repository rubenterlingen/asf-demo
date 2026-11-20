// dispatch.yml's one step: routes the event in ASF_EVENT.
import { apiUrl, required } from "../../lib/env.ts";
import { parseEvent } from "../../lib/event.ts";
import { connect, connectAsApp } from "../../lib/github.ts";
import { route } from "../../lib/router.ts";

const event = parseEvent(required("ASF_EVENT"));
const { gh, login } = await connectAsApp({
  apiUrl: apiUrl(),
  clientId: required("ASF_APP_CLIENT_ID"),
  privateKey: required("ASF_APP_PRIVATE_KEY"),
  repo: event.subject.repo,
});
try {
  console.log(
    await route(event, {
      target: gh,
      asf: connect({ apiUrl: apiUrl(), token: required("ASF_DISPATCH_TOKEN") }),
      asfRepo: required("GITHUB_REPOSITORY"),
      ref: required("GITHUB_REF"),
      appLogin: login,
    }),
  );
} finally {
  await gh.revokeToken();
}
