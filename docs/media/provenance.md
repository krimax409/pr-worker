# Visual evidence

All public GitHub screenshots were captured in a fresh signed-out Chromium context on this repository. No GitHub interface is mocked. The video visits real pages after the run; it is a walkthrough, not a live real-time recording of several minutes of CI.

| Item | Source |
|---|---|
| [Command](command.png), [live status](in-progress.png), [jobs](actions.png) | [Issue #1](https://github.com/krimax409/pr-worker/issues/1), [authorized command](https://github.com/krimax409/pr-worker/issues/1#issuecomment-7967399385), [run 51167878010](https://github.com/krimax409/pr-worker/actions/runs/51167878010). The first three frames were captured while the initial run was executing. |
| [First PR](pull-initial.png), [first approved repair](review-initial.png) | [PR #3](https://github.com/krimax409/pr-worker/pull/3) after two commits, including repair `aba0f6058317aa15cc7270002cb45d479920d1bc`. |
| [Follow-up in the same PR](same-pr.png), [final reviewer report](final-report.png) | [Follow-up](https://github.com/krimax409/pr-worker/pull/3#issuecomment-7967599846), [run 51169235984](https://github.com/krimax409/pr-worker/actions/runs/51169235984), reviewed head `34e7adbd27c8a8def20d0de70cf1dd441ce10ee7`. |
| Original page, desktop/mobile | [1200×800 desktop](before-desktop.png), [390×844 mobile](before-mobile.png) directly from the first Actions preview, immutable base `151c113c5a735c19fc5109faacfd712c39eab498`. |
| Approved footer, desktop/mobile | [desktop](after-desktop.png), [mobile](after-mobile.png) from the repair preview; only the approved label is new. |
| Smaller text in same PR | [desktop](smaller-desktop.png), [mobile](smaller-mobile.png), captured from the third commit, not a simulated CSS overlay. |
| [MP4 walkthrough](scenario.mp4) | A new browser recording of the above GitHub pages, encoded by FFmpeg. |
| [Menu motion comparison](menu-comparison.gif) | The actual source and head of [PR #4](https://github.com/krimax409/pr-worker/pull/4) rendered side-by-side in Chromium, preserving its button handlers. Computed opacity and transform durations were 350ms vs 160ms. FFmpeg encodes the recording; this is not a GitHub interface or a static mock. |

[Structured source/run/commit records](../evidence/hosted.json). The deterministic local provider is not evidence of commercial model quality, cost or latency. GitHub authentication may be required to download temporary Actions artifacts.

Comparing the follow-up previews as decoded RGB (not filesizes) found exactly 1,449 changed pixels per viewport. Desktop changes lie within x=133…311/y=608…620, mobile x=33…211/y=532…544. Everything outside the footer text is pixel-identical. [Pixel bounds](../evidence/footer-pixels.json).
