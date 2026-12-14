// 本插件没有页面侧逻辑。
// 它的全部工作由 manifest 里的 moekoe_native_hosts 声明：
// MoeKoe 主进程会在授权后直接拉起 host/node.exe，由它启动推荐增强代理。
// 这个文件只是为了保持标准 MV3 结构，避免加载器对无 background 的扩展报错。
