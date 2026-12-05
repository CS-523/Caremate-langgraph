# 第三方源码补丁说明（Patches）

本目录用于存放对 `third_party/` 下可编辑安装仓库所做的本地修改补丁（`.patch` 文件）。由于 `third_party/` 已被主仓库的 `.gitignore` 忽略，将改动导出为补丁后即可纳入主仓库进行版本控制，方便跨环境复现。

## 常用命令（在 `caremate_project/` 目录下执行）

- **查看某个三方库的本地改动**：
  ```bash
  git -C third_party/<repo> diff
  ```

- **将改动导出为补丁文件**（提交到主仓库）：
  ```bash
  git -C third_party/<repo> diff > patches/<repo>.patch
  ```
  > 注：如果在该三方库中新增了未跟踪的文件，导出前先执行 `git -C third_party/<repo> add -N <文件路径>`，再执行 `diff` 即可一并包含新文件。

- **在新环境中还原补丁**：
  ```bash
  git -C third_party/<repo> apply ../../patches/<repo>.patch
  ```
