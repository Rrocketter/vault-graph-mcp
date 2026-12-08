---
tags: [ops, runbook]
severity_levels: [1, 2, 3]
---
# Runbook

When the router stalls, work through these steps in order. ^restart

1. Page whoever is listed in [[On-call]].
2. Restart the workers:

```sh
# not a heading and #notatag
quill restart --all   # see [[Not A Note]]
```

Inline `[[Also Not A Link]]` and `#nottag` stay literal.

<!-- hidden [[Commented Out]] #hiddentag -->
%% private [[Obsidian Comment]] #privatetag %%

~~~
[[Tilde Fence]]
~~~

After recovery, write it up in the [[Incident Log]]. #ops/incident
Escalate to [[Amara Nwosu]] when a restart does not help.
