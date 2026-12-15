# Workspace Surface

承载写作工作台的共享布局与虚拟化文件目录，自由对话复用同一布局和目录呈现。项目中心不依赖编辑器、diff 和文件树交互代码。

- `WorkspaceSurface.tsx`：延迟装载 AppShell 与编辑器专用主题 Provider。
- `WorkspaceDockLayout.tsx`：项目和自由对话共用的文件区宿主布局，接收标签与内容，不要求内容有文件路径；支持目录位于左侧的分栏、窄态单栏自动折叠与浮层展开及遮罩关闭。
- `CompactWorkspaceDialog.tsx`：窄屏复用项目编辑器和目录，关闭前由工作区所有者保存内容；支持 Escape 和返回对话。
- `WorkspaceFileHeaderActions.tsx`：项目和自由对话共用的刷新、系统打开及文件定位按钮；调用方提供刷新动作和保存前置检查，附件可隐藏系统打开。
- `WorkspaceEmptyState.tsx`：在共享文件标签栏下提供不写入磁盘的创建、导入与 Skills 开始页。
- `WorkspaceProjectSidebar.tsx`：随侧栏模块装载真实项目文件树，避免目录数据就绪后再串行等待模块，并呈现空白项目提示。
- `WorkspaceFileTree.tsx`：受控、带文件名筛选的虚拟化文件树，展示服务端目录截断提示；浏览器使用原生 Tab 出入；仅在提供相应回调时启用拖动、重命名和删除。
- `WorkspaceFileTreeRow.tsx`：文件树可见行、右键菜单和行内编辑。
- `useWritingWorkspaceState.ts`：文件树展开状态的持久化及新建、导入、移动、重命名、删除操作；目录读取和文档缓冲仍由 AppShell 组合。AppShell 在绘制前复用已有目录，每次重新激活先推进既有 revision（保留首帧快照），再通过同一 in-flight 链路发起本次激活后的读取；locator 比较与失效沿用候选 root 的规范化规则；重定位或移除清理对应缓存，刷新失败保留当前目录及编辑内容并提供重试。
- `WorkspaceCreateEntryDialog.tsx`：新建文件/文件夹的受控展示和输入法提交保护。
- `useWorkspaceProjectSurface.ts`：冷启动状态与创建、导入、Skills 命令的编排边界。
- `workspace-file-actions.ts`：文件级本地系统操作的可测试应用边界。
- `workspace-file-tree-model.ts`：原生文件快照到稳定层级节点的纯投影。
- `__tests__/`：目录投影、空目录与文件级本地操作回归测试。
