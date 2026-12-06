# Team 成员沙盒

PilotDeck 使用 `@anthropic-ai/sandbox-runtime`（简称 srt，当前固定为 `0.0.83`）限制 Team 成员在本机的文件和网络操作。Leader 和 Teammate 都可以配置，每个角色各自保存规则。

## 配置入口和启用方式

在侧栏的 **团队 / Teams → Leaders 或 Teammates → 新建 / 编辑** 中，勾选 **为此成员启用沙盒**，填写 srt 原生 JSON 规则，然后保存。JSON 格式错误会阻止页面保存；服务端还会按当前 srt schema 检查字段和值，拼错的字段也会报错。

规则保存在角色的 `config.sandbox` 中，不属于某个 Team。同一角色被多个 Team 引用时，这些 Team 在读取最新配置时会使用同一份规则。需要不同规则时，可以创建或 Fork 成不同角色。

- 未提供 `sandbox`，或者值为 `null`：使用原来的运行方式，不启动沙盒。
- `sandbox` 是有效的规则对象：在 srt 限制下启动成员进程。
- 关闭页面上的开关并保存：写入 `sandbox: null`。
- 缺少系统依赖、配置无效、权限不足或启动超时：报告失败，不会自动改成无沙盒运行。

配置库保存不会修改已经启动的进程。规则沿用 Team 原有的配置快照机制：忙碌中的运行继续使用原快照，后续允许刷新配置的空闲人类运行才读取新配置。想让正在运行的成员立即停止使用旧规则，需要先停止它。

## 成员运行在哪里

```text
Gateway：管理会话、Team 调度、消息和人类审批
    ├─ 配置了规则的 Leader → 独立的 srt 成员进程
    │                         └─ Agent Loop、文件工具、Bash、本地 MCP、hooks
    ├─ 配置了规则的 Teammate → 独立的 srt 成员进程
    │                           └─ Agent Loop、文件工具、Bash、本地 MCP、hooks
    └─ 未配置规则的成员 → 保留原来的运行方式
```

成员访问的仍然是真实文件。例如两位成员都能读取 `/data/workspace-A/results`，其中一位有权修改文件后，另一位下次读取就能看到变化。PilotDeck 不复制 workspace，也不为每个成员建立 workspace 临时副本。启动时只会生成一个保存 srt 设置的小型临时目录，关闭进程时清理它。

文件限制作用于整个成员进程及其子进程。因此，直接使用 Node 文件接口的 `read_file`、`write_file`，通过 Bash 启动的命令，以及成员启动的本地 MCP，都会受到同一份规则限制。

Gateway 与成员通过私有管道传递消息和审批。Gateway 固定消息发送者的成员身份，不提供“替成员读任意文件”或“替成员执行任意命令”的接口。Gateway 自己的配置管理、消息保存等管理工作仍在主进程中进行。

远程 MCP 在另一台机器或另一个服务中执行。srt 可以限制成员是否能够连接该服务，但不能限制远程服务在它自己的机器上读写什么。已经运行在成员进程之外的本地服务也遵循这个区别。

## 一份可修改的规则示例

假设科研成员需要读取共享材料，只能修改 `/data/workspace-A/experiments`，不能读取一份私人文件。可以从下面的例子开始，把路径和模型服务地址替换为真实值：

```json
{
  "network": {
    "allowedDomains": ["api.example.com"],
    "deniedDomains": []
  },
  "filesystem": {
    "denyRead": ["/data/private/secret.txt"],
    "allowWrite": [
      "/data/workspace-A/experiments",
      "/data/workspace-A/.pilotdeck",
      "/Users/alice/.pilotdeck"
    ],
    "denyWrite": [
      "/data/workspace-A/raw-data",
      "/data/workspace-A/plan"
    ]
  }
}
```

这里的 `/Users/alice/.pilotdeck` 只是示例，应该替换为本次 PilotDeck 实际使用的 `pilotHome`。它提供了较宽的运行数据权限，便于先跑通；如果需要保护其他成员的记录，应根据下面的说明缩小范围。

这份规则的含义是：

- 默认可以读取文件；`denyRead` 中列出的文件不能读取。需要更严格的读取范围时，可以使用原生 `allowRead`，在较大的 `denyRead` 范围中重新允许必要目录。规则必须保留 Node、PilotDeck 程序、配置、技能等启动所需的读取权限。
- `allowWrite` 列出允许修改的位置。成员不能因为当前工作目录位于 workspace A，就自动获得整个 workspace A 的写权限。
- `denyWrite` 可以在允许修改的目录中进一步禁止某个子目录或文件。srt 自身也有临时目录等基础运行规则，所以不要把空的 `allowWrite` 理解成“操作系统中绝对没有任何位置可写”。
- `allowedDomains` 需要包含模型 API，以及所选工具、远程 MCP 和其他功能实际使用的服务。未允许的连接会失败。
- 若模型运行在本机，例如 `http://127.0.0.1:1234`，应明确允许 `127.0.0.1:1234`。成员的 Node 模型请求会通过 srt 代理检查，不会因为是本机地址就跳过规则。

PilotDeck 不自动给规则增加 workspace、运行目录或网络权限，也不把自定义格式转换成 srt 格式。srt 原生提供的宽松选项也会保留原意，是否使用由配置者决定。

## 别忘记会话记录和工具结果

Agent Loop 除了修改任务文件，还需要写会话记录、工具结果，以及某些日志或缓存。规则若只允许修改 `experiments`，成员可能在开始执行前就因无法保存记录而失败。

主要路径包括：

| 用途 | 路径 |
| --- | --- |
| Teammate 对话及工具结果 | `<pilotHome>/team-runtime/contexts/<activation>/<participant>/` |
| Leader 对话记录与子任务记录 | `<pilotHome>/projects/<projectId>/chats/<session>.jsonl` 和同级 `<session>/subagents/` |
| Leader 工具结果 | `<workspace>/.pilotdeck/tool-results/<session>/` |
| 其他运行数据 | 根据功能可能写入 `pilotHome` 下的用量记录、路由日志、插件缓存等 |

路径中的 activation、participant 和 session 会经过路径安全处理。它们不是可以直接填入规则的模板变量；PilotDeck 不会替换这些占位符。跨项目复用角色时，也需要自行检查固定路径是否适用。

允许读写整个 `pilotHome` 比较方便，但也意味着成员能够通过本地文件工具访问其中符合规则的其他配置和记录。**会话不同并不等于记录在文件层面保密。** 如果需要保护其他成员的记录，应限制读取和写入范围，并只放行必要的运行目录。不要把“成员的实验目录不能互相修改”和“成员的全部运行数据彼此保密”当成同一件事。

## 人类审批和停止

工具审批与沙盒规则同时生效。即使用户在工具卡片中选择允许，操作仍然必须满足 srt 规则；`bypassPermissions` 也只跳过普通工具审批，不会撤销沙盒限制。本次实现没有增加退出沙盒重试的入口。

停止 Team 或取消成员执行时，PilotDeck 关闭对应成员进程，并清理启动时能够找到的工具子进程，包括普通的独立进程组。进程树清理属于尽力清理，不应把它当成能追踪恶意程序通过任意方式脱离父进程后的保证。

## macOS 和 Linux

- **macOS**：srt 使用系统的 `sandbox-exec`。本次已经在 macOS 上通过真实沙盒集成测试。
- **Linux**：srt 使用 bubblewrap，需要系统可用的 `bwrap`、`socat`、`rg`，以及可用的用户命名空间等系统能力。PilotDeck 不自动安装或修改这些系统设置。受限制的容器环境可能无法启动，需要检查 srt 错误和运行环境。
- 本次没有在 Linux 主机上实测。集成测试支持 Linux，准备好依赖后可以运行同一组测试。

开发时可以运行：

```bash
node --import tsx --test --test-timeout 100000 tests/sandbox/*.spec.ts
```

构建后可以验证发布路径：

```bash
npm run build
node --test --test-force-exit --test-timeout 100000 dist/tests/sandbox/*.spec.js
```

这些测试使用本机模拟模型服务和临时测试文件，实际启动 srt、Agent Loop、Bash 和本地 MCP，检查允许操作、禁止操作、共享文件、人类审批、启动失败及停止清理。
