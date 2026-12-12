# Central Operating System
Imagine a personal assistant that addresses your every verbal or written request without arguement, complaint, or personal reservations against what it is you're asking. It needn't formulate a fake response, but it also doesn't require the internet to produce an accurate response: the limit of local models is typically the latter.
COS is an AI system (despite what the name entails, its actually a reference to [this](https://youtu.be/bChktIGvVAEA)). It describes an agent that runs on your own machine, dictates your speech, responds verbally, and carries out tasks without any friction, only bound by your locally downloaded information bank. The ideal default is an abliterated model such that you never must feel it is trying to fight you. I find this the only way to truly own your "Central Operating System."
The strength compared to other local systems is that the accuracy and knowledge of local models is bound by their weights and their information available, and the solution prescribed here is to give it the largest general knowledge base you reasonably can to get a somewhat intelligent system. Surely there will be better ideas in the future of how to really enable local models as personal assistants, and I look forward to seeing them. For now however, this is my solution
This project is about shaping your AI system as YOUR own agent, or work "companion," which you set the rules for and control.

## Technical Overview
This is essentially an "expansion pack" of sorts for the pi AI harness, as it lends itself very well to highly customized local setups. You as the user however, should be able to use it right out of the box without worrying about tracking down dependencies.
- NVIDIA cards run on a prebuilt CUDA build;
- graphics built into the CPU, Intel Arc and AMD cards run on Vulkan;
- with no GPU, the model runs on the CPU.

| Folder | Contents |
|---|---|
| `cartridges/` | Domain modules, tools, the lookup engine (C++/Python), evals, harness |
| `pi-agent/` | Pi config: AGENTS.md, extensions, models.json, settings |
| `profiles/` | llama-server profiles (these become templates) |
| `bin/` | `qwen-server`, `pi-local`, `book-search`, `books-index`, `ccheck`, `ency-voice` |

Large or personal data never goes in the repo: models, ZIMs, indexes, books, sessions, casebooks and eval runs.

## Install
Voice (optional): push-to-talk dictation and a robot voice for replies, see [docs/VOICE.md](docs/VOICE.md).

```bash
git clone https://github.com/bremnerlg/encyclopidia.git && cd encyclopidia && ./install.sh
```

It needs bash, git, sudo, and curl or wget; on an NVIDIA card it also needs the proprietary driver (`nvidia-smi`
must work). The installer installs every other package it needs, only those that are missing, and asks for your
sudo password once.

The wizard asks where the model runs, which assistants to install, where your Kiwix files and books are, and which
voice features you want. See [docs/INSTALL.md](docs/INSTALL.md) for `--yes`, `--dry-run`, and how to reproduce a
setup on other hardware. Tests: `tests/run.sh`. Portability: [docs/PORTING.md](docs/PORTING.md).
