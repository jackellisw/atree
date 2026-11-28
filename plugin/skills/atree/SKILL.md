---
name: atree
description: Open the atree viewer, the live graph of this repo's planned pieces and the sessions working on them. Use when the user wants to see the plan's progress or what needs them.
---

# atree

Run `atree open` from the repo. It starts the viewer server if it is not running, then opens the graph in the browser. Tell the user the URL it prints. The `/atree` command does the same without a model turn.

The viewer lists the pieces that need the user, ranked by how much work each one unblocks.

If the page shows "No plan in this repo yet", the repo has no plan. Offer to make one with the atree-plan skill, or `/atree-plan <feature>`.
