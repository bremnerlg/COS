# Central Operating System
Imagine a personal assistant that addresses your every verbal or written request without argument, complaint, or personal reservations against what it is you're asking. The "cans and cannots," are set by you and you alone, not a board or agency from hundreds of miles away.

COS is an AI system (despite what the name entails, it's actually a reference to [this](https://youtu.be/bChktIGvVAE)). It describes an agent that runs on your own machine, takes dictation of your speech, responds verbally, and carries out tasks without any friction, only bound by your locally downloaded information bank.
The ideal default is an abliterated model such that you never must feel it is trying to fight you. I find this the only way to truly own your "Central Operating System." However, by default you're given four model tiers:
- WALL-E (Clean, fast, a little dumb)
- R2D2 (Most accurate, but sanitized)
- COS (Most guardrails removed, slight accuracy hit: 13 refusals in 100 against R2D2's 99)
- Skynet (Absolute least guardrails, similar accuracy to COS, but less stable)

I've included various selections of Qwen 3.5 models tweaked to these ideals, but you may change them to any model you choose.

The strength compared to other local systems is that the accuracy and knowledge of local models is bound by their weights and their information available, and the solution prescribed here is to give it the largest general knowledge base you reasonably can to get a somewhat intelligent system. Surely there will be better ideas in the future of how to really enable local models as personal assistants, and I look forward to seeing them. For now however, this is my solution.
This project is about shaping your AI system as YOUR own agent, or work "companion," which you set the rules for and control.

## Technical Overview
This is essentially an "expansion pack" of sorts for the pi AI harness, as it lends itself very well to highly customized local setups. You as the user however, should be able to use it right out of the box without worrying about tracking down dependencies.
COS runs as a Pi of its own: the `cos` command starts COS's own Pi on its own configuration folder, so a Pi you already have, and its `~/.pi/agent`, is never touched.
- NVIDIA cards run on a prebuilt CUDA build;
- graphics built into the CPU, Intel Arc and AMD cards run on Vulkan;
- with no GPU, the model runs on the CPU.

| Folder | Contents |
|---|---|
| `cartridges/` | Domain modules, tools, the lookup engine (C++/Python), evals, benchmarks, harness |
| `pi-agent/` | Pi config: AGENTS.md, extensions, models.json, settings |
| `templates/` | llama-server profiles for each model |
| `bin/` | `cos`, `qwen-server`, `cos-index`, `books-index`, `book-search`, `ccheck`, `cos-voice` |
| `lib/`, `manifests/` | the installer's steps, and the models, archives and packages it installs |
| `docs/` | installing, voice and porting |

Large or personal data never goes in the repo: models, ZIMs, indexes, books, sessions, casebooks and eval runs.

## Install
Voice (optional): push-to-talk dictation, a wake word (the name of the model in use) and a robot voice for replies,
see [docs/VOICE.md](docs/VOICE.md).

```bash
git clone https://github.com/bremnerlg/COS.git && cd COS && ./install.sh
```

Then start it with `cos` in any folder.

It needs bash, git, sudo, and curl or wget; on an NVIDIA card it also needs the proprietary driver (`nvidia-smi`
must work). The installer installs every other package it needs, only those that are missing, and asks for your
sudo password once.

The wizard asks where the model runs, which assistants to install, which Kiwix archives to download (82 to choose
from: Wikipedia and its topic selections, Wiktionary and the other Wikimedia sites, 49 Stack Exchange sites), where
your books are, and whether you want voice. After adding books or archives later, run `cos-index`. See
[docs/INSTALL.md](docs/INSTALL.md) for `--yes`, `--dry-run`, and how to reproduce a setup on other hardware. Tests:
`tests/run.sh`. Portability: [docs/PORTING.md](docs/PORTING.md).

## License
COS is free software under the GNU General Public License, version 3: see [LICENSE](LICENSE).
