# Add the ticket center to sub2api

[中文](zh-CN/sub2api-menu.md) · sub2api-ticket is not an official sub2api project; it plugs into
sub2api's custom menu without changing sub2api.

## Add the menu item

In the sub2api admin console, open the **custom menu** settings and add an item:

| Field | Value |
| --- | --- |
| Name | for example `工单中心` / `Support tickets` |
| Visibility | **All users** |
| URL | your `PUBLIC_URL`, for example `https://tickets.example.com/` |

Save, reload sub2api and click the new item: the ticket center opens inside sub2api and signs the
user in.

Make it visible to **all users**, not admins only: everyone needs it to submit tickets, and your
agents are usually not sub2api admins.

## How the embedding works

- sub2api shows the page in an iframe and adds the user's sign-in token, the user id, the address
  of the sub2api page and a few display parameters (`token`, `user_id`, `src_url`, `src_host`,
  `theme`, `lang`, `ui_mode=embedded`) to the URL.
- The app removes the token and the user id (`token`, `user_id`, and sub2api's `src_url` /
  `src_host`) from the address bar at once; `theme`, `lang` and `ui_mode` stay. It sends the token
  to its own server, which checks it with `SUB2API_BASE_URL/api/v1/user/profile`. The token is never stored or logged. The
  user gets a 12-hour session kept in the tab (no cookies, so browsers that block third-party
  cookies in iframes are no problem).
- The app answers with `Content-Security-Policy: frame-ancestors <origin of SUB2API_BASE_URL>`:
  **only your sub2api may embed it.** The origin (scheme, host and port) of `SUB2API_BASE_URL` must
  be exactly the address your users open sub2api at. If sub2api is reachable under several
  addresses, embedding works only under the configured one.

## The entry for agents

There is no separate menu item for agents. The same item shows requesters **My tickets**, and agents
and admins also get the **Ticket queue** and, for admins, the settings. Who is an agent or admin is
set in the ticket center itself ([configuration](configuration.md#who-is-an-admin)).

Agents who prefer a full browser tab can use sub2api's "open in new tab" link on the custom page:
it carries the token too.

Tell users where to find it, for example in your sub2api contact information or help pages
("submit a ticket under Support tickets").

## Questions

**The menu item shows a blank page.**

- The browser refused to embed the page: its console says something like "Refused to frame …
  because an ancestor violates … frame-ancestors". `SUB2API_BASE_URL` does not match the address
  sub2api is opened at (`http` vs `https`, `www.` or not, another port). Fix the variable and
  restart or redeploy.
- sub2api runs on `https` and `PUBLIC_URL` is `http`: browsers block mixed content. Serve the
  ticket center over HTTPS.
- A reverse proxy in front of the app adds `X-Frame-Options` or its own `Content-Security-Policy`.
  Remove them ([Node: reverse proxy](deploy/node.md#reverse-proxy)).
- The app is not running: open `PUBLIC_URL/healthz` directly.

**"Session expired. Please refresh the page".** Sessions last 12 hours. Reload the sub2api page
(not only the frame): sub2api then passes a fresh token. The same applies after a user's role
changed in sub2api.

**"Unable to sign in" when opening the address directly.** The app has no login page of its own;
open it from the menu item in sub2api. "Sign-in failed" with "Cannot reach the site" means the
server could not reach `SUB2API_BASE_URL` (check outbound access from the server or container).

**Why do links in email open the ticket center directly and not the page inside sub2api?** sub2api's
custom page does not pass its own address parameters on to the iframe, so a link cannot point at
one ticket inside sub2api. Mail links therefore go straight to the ticket center
(`PUBLIC_URL/t/<number>?k=…`) with a signed code that is valid for 14 days, for one ticket and one
recipient; it opens a restricted session for just that ticket. The **Open in …** button on that
page (with your site name) leads back into sub2api for everything else. Admins can turn these links off or revoke them all; see
[UPGRADING](UPGRADING.md#deep-links-in-emails).
