# assist

The canary's app that runs an agent: the agent reads firms and learns notes
from them, so erasing a firm chains the derived erasure.

- `read_firm` is off rest, mcp and cli: CAP-15 (d), only the agent reads firms, on the job surface.
- `learn_note` is off rest, mcp and cli: CAP-15 (d), only the agent learns, on the job surface.
- `erase_firm` is off rest, mcp and cli: CAP-15 (b), a hard delete an operator runs as a job.
