# Third-party notices

This plugin is an unofficial DeepSeek Harness port of
[`@zhuweiyou/magpie-marvis`](https://github.com/zhuweiyou/magpie-marvis) 0.11.0.
The files under `src/` come from that package and retain its implementation;
its repository had no license file at the time this port was written. Confirm
redistribution terms with the upstream author before publishing a package.

The icon comes from the same package's `magpie.icon` artwork.

The WorkBuddy auth and request implementation under `src/workbuddy-auth/`
comes from `@magpie-community/opencode-workbuddy-auth` 0.2.82 (MIT).

The DSH adapter follows integration patterns from
[`@axiaohungry/dsh-llm-workbuddy`](https://github.com/Axiaohungry/dsh-llm-workbuddy)
(MIT), including registering a custom `PiAiAdapter` provider with a
`dsh-llm-pi-ai`-shaped settings schema and directory entry.

This is not affiliated with Tencent, Marvis, or the authors of the projects
above.
