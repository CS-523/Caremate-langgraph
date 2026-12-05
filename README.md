# CareMate Project 环境与目录初始化指南

本项目在无 Docker 权限的容器环境下运行，核心代码位于当前仓库，大型第三方可编辑源码（`third_party/`）与本地向量库（`qdrant_storage/`）已通过 `.gitignore` 排除在 Git 版本控制之外。本文档说明如何从零还原这两部分目录及对应的 Conda 环境。

---

## 一、获取 `third_party/`（可编辑源码目录）

在 `caremate_project/` 根目录下执行以下命令克隆所需三方仓库：

```bash
mkdir -p third_party
cd third_party

# 1. 在线应用环境（caremate_app）所需
git clone https://github.com/langchain-ai/langgraph.git    # 参考 commit: 1947e3b58
git clone https://github.com/unclecode/crawl4ai.git        # 参考 commit: 4e4bab5

# 2. 离线数据处理环境（caremate_ingest）所需
git clone https://github.com/modelscope/FunASR.git         # 参考 commit: 9d3e62bc0
git clone https://github.com/Breakthrough/PySceneDetect.git # 参考 commit: d072c945
git clone https://github.com/yt-dlp/yt-dlp.git             # 参考 commit: cf8ce41aa

cd ..
```

### 可选：应用补丁与只读保护
- 如果 `patches/` 目录下存在 `.patch` 补丁文件，请按 [patches/README.md](patches/README.md) 说明执行 `git -C third_party/<repo> apply ../../patches/<repo>.patch` 还原修改。
- 为防止误改三方源码，可将目录设为只读：
  ```bash
  chmod -R a-w third_party
  ```

---

## 二、创建 Conda 环境并安装依赖

为避免 PyTorch/音视频依赖与在线 Agent/前端依赖冲突，环境拆分为 `caremate_app` 和 `caremate_ingest` 两个 Python 3.11 环境：

### 1. 在线应用环境（`caremate_app`）

```bash
conda create -n caremate_app python=3.11 -y
conda activate caremate_app
pip install -r requirements-app.txt
```

> **说明**：
> - Ubuntu 20.04 容器环境不支持新版 Playwright/Patchright Chromium，因此在线网页正文提取推荐直接使用 `trafilatura` + `requests`，无需执行 `crawl4ai-setup`。
> - `requirements-app.txt` 中已锁定 `opentelemetry-*==1.44.0` / `0.65b0`，用于解决 `chainlit` 依赖的 `traceloop-sdk` 导入报错。

### 2. 离线数据处理环境（`caremate_ingest`）

```bash
conda create -n caremate_ingest python=3.11 -y
conda activate caremate_ingest
pip install -r requirements-ingest.txt
```

> **说明**：
> - `requirements-ingest.txt` 默认使用 PyTorch CUDA 12.4 源（`torch==2.6.0+cu124`、`torchaudio==2.6.0+cu124`），并采用 `opencv-python-headless` 以适配无 `libGL.so.1` 的容器环境。
> - 如需 `yt-dlp` 合并音视频流或 `FunASR` 调用系统 `ffmpeg`，可额外执行 `conda install -c conda-forge ffmpeg -y`。

---

## 三、获取与使用 `qdrant_storage/`（本地向量库）

无需 Docker，采用以下任一方式即可生成并持久化 `qdrant_storage/`：

### 方式 A：Python 本地嵌入式模式（推荐 MVP 阶段）
在 `caremate_app` 或 `caremate_ingest` 环境中运行如下代码，会在当前目录下自动创建 `qdrant_storage/` 文件夹：

```python
from qdrant_client import QdrantClient

client = QdrantClient(path="./qdrant_storage")
```

> **注意**：本地嵌入式模式不支持多进程同时写入，跑离线入库脚本时请勿同时运行在线写入进程。

### 方式 B：官方预编译单文件服务（需要多进程并发读写时）
```bash
mkdir -p third_party/qdrant_bin && cd third_party/qdrant_bin
wget https://github.com/qdrant/qdrant/releases/latest/download/qdrant-x86_64-unknown-linux-gnu.tar.gz
tar -xzf qdrant-x86_64-unknown-linux-gnu.tar.gz
./qdrant   # 默认监听 6333 端口，数据存储在当前目录 storage/
```

---

## 四、环境验证

```bash
# 1. 验证 caremate_app
conda activate caremate_app
python -c "import langgraph.graph, crawl4ai, chainlit, trafilatura; print(langgraph.graph.__file__); print(crawl4ai.__file__)"
python -c "from qdrant_client import QdrantClient; print(QdrantClient(path='./qdrant_storage'))"
python -c "from ddgs import DDGS; print(list(DDGS().text('七彩神仙鱼', max_results=2)))"

# 2. 验证 caremate_ingest
conda activate caremate_ingest
python -c "import torch, funasr, scenedetect, yt_dlp; print('CUDA:', torch.cuda.is_available()); print(funasr.__file__)"
cd crawler && scrapy list
```
