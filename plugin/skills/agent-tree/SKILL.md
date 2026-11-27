---
name: agent-tree
description: Open the agent-tree viewer, the live graph of this repo's planned pieces and the sessions working on them. Use for /agent-tree, or when the user wants to see the plan's progress or what needs them.
---

# agent-tree

Run `agent-tree open` from the repo. It starts the viewer server if it is not running, then opens the graph in the browser. Tell the user the URL it prints.

The viewer lists the pieces that need the user, ranked by how much work each one unblocks.

If the page shows "No graph yet", the repo has no plan. Offer to make one with the plan-feature skill.
