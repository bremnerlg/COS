# COS: the Central Operating System

A local AI research and coding assistant: the Pi coding agent on a llama.cpp model server, with offline knowledge
(Kiwix ZIMs, books, ESP-IDF docs) and checked tools for C99/embedded, assembly, electronics and maths. The pure-bash
setup wizard (`install.sh`) reproduces the setup on any Linux machine:
- NVIDIA cards run on a prebuilt CUDA build;
- graphics built into the CPU, Intel Arc and AMD cards run on Vulkan;
- with no GPU, the model runs on the CPU.

| Folder | Contents |
|---|---|
| `cartridges/` | Domain modules, tools, the lookup engine (C++/Python), evals, harness |
| `pi-agent/` | Pi config: AGENTS.md, extensions, models.json, settings |
| `profiles/` | llama-server profiles (these become templates) |
| `bin/` | `qwen-server`, `pi-local`, `cos-index`, `books-index`, `book-search`, `ccheck`, `cos-voice` |

Large or personal data never goes in the repo: models, ZIMs, indexes, books, sessions, casebooks and eval runs.

## Install
Voice (optional): push-to-talk dictation and a robot voice for replies, see [docs/VOICE.md](docs/VOICE.md).

```bash
git clone https://github.com/bremnerlg/COS.git && cd COS && ./install.sh
```

It needs bash, git, sudo, and curl or wget; on an NVIDIA card it also needs the proprietary driver (`nvidia-smi`
must work). The installer installs every other package it needs, only those that are missing, and asks for your
sudo password once.

The wizard asks where the model runs, which assistants to install, where your Kiwix files and books are, and which
voice features you want. See [docs/INSTALL.md](docs/INSTALL.md) for `--yes`, `--dry-run`, and how to reproduce a
setup on other hardware. Tests: `tests/run.sh`. Portability: [docs/PORTING.md](docs/PORTING.md).

## License
COS is free software under the GNU General Public License, version 3: see [LICENSE](LICENSE).
