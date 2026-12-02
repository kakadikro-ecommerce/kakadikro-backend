import puppeteer from "puppeteer";

/**
 * Launch Chromium for shipping-label PDFs.
 * On Amazon Linux / EC2, install Chrome shared libraries with dnf/yum first.
 */
export const launchLabelBrowser = async () => {
  const executablePath =
    process.env.PUPPETEER_EXECUTABLE_PATH ||
    process.env.CHROME_PATH ||
    undefined;

  return puppeteer.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--disable-software-rasterizer",
      "--font-render-hinting=none",
      "--single-process",
    ],
  });
};
