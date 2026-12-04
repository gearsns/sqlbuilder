import { defineConfig } from 'vite';

export default defineConfig({
  base: './', // サブパス配下や静的ホスティングでも動くよう、相対パスで出力
});
