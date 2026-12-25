# Writing Editor

在通用项目文件树之上提供 Markdown 编辑、选区操作和兼容旧写作文件的展示标签；不拥有项目创建或目录结构。

- `NovelDocumentEditorPanel.tsx`：Markdown 编辑；调用方按正文读取状态控制可编辑性。正文含注释或脚注时只读，并提供切换到原文视图的按钮；文件头隐藏且不计字数，提示条可切到原文视图修改，保存时原样拼回。
- `NovelDocumentTabStrip.tsx`：基于共享 `WorkspaceTabStrip` 的文档标签栏适配器，透传未保存圆点、超宽溢出搜索、拖拽排序、右键批量关闭/定位、中键关闭、`Cmd/Ctrl+W` 优先级关闭与铺满切换能力。
- `useWritingDocument.ts`：Project 文件的文档生命周期。同一文件只有一份 `text-document-state` 草稿，写作视图（仅 Markdown）和原文视图共用；负责富文本 flush、自动保存与磁盘重载。空字符串是有效快照，读取失败时保留待提取的编辑并阻止保存和离开。
- `novel-file-display.ts`：旧写作文件的兼容展示标签。
- `__tests__/`：编辑与导航布局回归。
