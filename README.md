# React + TypeScript + Vite

This template provides a minimal setup to get React working in Vite with HMR and some Oxlint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/)

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Expanding the Oxlint configuration

If you are developing a production application, we recommend enabling type-aware lint rules by installing `tsrs` and editing `.oxlintrc.json`:

```json
{
  "$schema": "./node_modules/oxlint/configuration_schema.json",
  "plugins": ["react", "typescript", "oxc"],
  "options": {
    "typeAware": true
  },
  "rules": {
    "react/rules-of-hooks": "error",
    "react/only-export-components": ["warn", { "allowConstantExport": true }]
  }
}
```

See the [Oxlint rules documentation](https://oxc.rs/docs/guide/usage/linter/rules) for the full list of rules and categories.

## 部署

本项目是纯静态 PWA 网站，不需要后端服务器。将打包生成的 `dist` 文件夹上传到任意支持 HTTPS 的静态托管平台即可在电脑和手机上打开并安装到主屏幕。

### 第一步：在本地打包生成 `dist` 文件夹

1. 确保电脑已安装 [Node.js](https://nodejs.org/)（建议 LTS 版本）。
2. 打开终端（Windows 可用 PowerShell，Mac 可用「终端」），进入本项目文件夹。
3. 如果是第一次在该电脑上运行，先安装依赖：
   ```bash
   npm install
   ```
4. 执行打包命令：
   ```bash
   npm run build
   ```
5. 命令完成后，项目根目录下会出现一个名为 `dist` 的文件夹，里面就是可以部署的全部静态文件。

### 第二步：上传 `dist` 文件夹（二选一）

#### 方式 A：部署到 Netlify（网页拖拽，最简单）

1. 注册并登录 [Netlify](https://www.netlify.com/)。
2. 在 Netlify 控制台新建站点，选择手动上传（或直接打开 [Netlify Drop](https://app.netlify.com/drop) 页面）。
3. 把本地生成的整个 `dist` 文件夹直接拖入网页上传区域，按页面提示等待发布完成。
4. 发布后会得到一个 `https://...netlify.app` 网址，打开即可使用；后续更新代码只需重新 `npm run build`，再按页面提示上传新的 `dist` 文件夹即可。

#### 方式 B：部署到 Cloudflare Pages

1. 注册并登录 [Cloudflare](https://dash.cloudflare.com/) 控制台。
2. 进入 Workers & Pages（静态网站托管）页面，选择创建 Pages 项目并使用「直接上传（Direct Upload）」方式，按页面提示为项目命名。
3. 将本地生成的 `dist` 文件夹拖入上传区域（或通过文件选择器选中 `dist`），按页面提示完成部署。
4. 部署完成后会得到一个 `https://...pages.dev` 网址，访问即可使用。

### 路径与使用注意事项

- **根路径与子路径说明**：当前 `vite.config.ts` 中 PWA 的 `start_url` 和 `scope` 均设为 `'/'`，前提是部署在网站**根路径**（Netlify 和 Cloudflare Pages 默认均为根路径）。如果你准备部署到**子路径**（例如 GitHub Pages 的 `https://用户名.github.io/仓库名/`），需要同步修改 `vite.config.ts` 中的 `base` 选项以及 `manifest` 里的 `start_url`、`scope` 等路径后再重新打包。
- **安装到主屏幕**：手机和电脑浏览器安装 PWA 需要通过 HTTPS 访问，Netlify 和 Cloudflare Pages 都会自动提供 HTTPS。
- **数据存储**：导入的书籍、阅读进度、翻译缓存与 DeepSeek API Key 均只保存在各自设备的本地浏览器（IndexedDB）中，不会上传到托管服务器。

