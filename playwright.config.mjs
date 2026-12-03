import {defineConfig} from '@playwright/test';
const port=process.env.PORT||'4176',baseURL=`http://127.0.0.1:${port}`;
export default defineConfig({
  testDir:'test/browser',workers:1,fullyParallel:false,timeout:60000,
  use:{baseURL,headless:true,actionTimeout:15000,launchOptions:{executablePath:process.env.PLAYWRIGHT_CHROME||(process.platform==='win32'?'C:/Program Files/Google/Chrome/Application/chrome.exe':undefined)},trace:'retain-on-failure',screenshot:'only-on-failure'},
  webServer:{command:'npm run preview',url:baseURL+'/frank-n-hotel-admin.html',reuseExistingServer:!process.env.CI,timeout:60000}
});
