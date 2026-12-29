# Better Sessions · 更好的会话面板

Hermes Desktop 插件。发送普通聊天消息后，插件把尚未置顶的会话追加到原生「已置顶」列表末尾。**已有置顶保持原位**，不会因为继续聊天打乱你的排序。

## 安装

1. 下载 [plugin.js](https://raw.githubusercontent.com/lemon-peach/hermes-plugin-better-sessions/main/plugin.js)。无需构建，也不需要安装 npm 依赖。
2. 在 Hermes Desktop 的插件管理页打开桌面插件目录，新建 `better-session-panel` 文件夹，把下载的文件放进去。最终路径为 `desktop-plugins/better-session-panel/plugin.js`。升级前请先将旧文件备份到插件目录外。
3. 在插件管理页确认「更好的会话面板」已启用。如果没有自动加载，在命令面板运行 **Reload desktop plugins**。

关闭插件即可停用，已有置顶会保留。卸载时移除上面的插件文件夹。

## 使用范围

- 面向 Windows 版 Hermes Desktop 的 Portal 聊天界面，支持本机默认档案与共用本机网关的命名档案。使用原生置顶列表，不添加分组控件。
- 打开、切换、重命名会话和后台回复不会触发置顶。手动取消置顶后，下一次独立发送成功时可以重新置顶。不会扫描或补置顶历史消息。
- 空标签长时间闲置后首次发送，只要原连接和会话绑定仍可核实，插件会等待真实列表确认目标未置顶。若无法确认归属或置顶状态，插件跳过该次操作。插件加载前已经打开的会话，可先从侧栏重新打开。
- 插件依赖桌面端内部接口。新版宿主、远程网关、其他客户端和弹出窗口不保证兼容。详见[触发规则和验收清单](docs/append-pin-scope.md)。

## 开发与验证

在仓库根目录使用 Node.js 24 或更高版本运行：

```sh
npm run check
npm test
```

仅复跑隔夜首发回归：

```sh
node --experimental-vm-modules --test --test-name-pattern="Portal overnight tab:" tests/ui-adapter.test.mjs
```

可选的宿主检查需要完整的 Hermes Agent Git 仓库、对应版本的标签及宿主桌面开发依赖。将下方路径换为宿主仓库根目录：

```sh
node --experimental-vm-modules scripts/verify-host.mjs /path/to/hermes-agent
```

宿主检查会校验源码版本，通过内存传输运行真实客户端和部分宿主逻辑，不会启动桌面应用。它不能代替实机和数据库持久化验收。
