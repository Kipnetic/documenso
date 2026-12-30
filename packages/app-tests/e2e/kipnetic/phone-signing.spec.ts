import { prisma } from '@documenso/prisma';
import { expect, test } from '@playwright/test';
import { DocumentStatus } from '@prisma/client';

import { apiSeedPendingDocument } from '../fixtures/api-seeds';
import { getCanvasBox, getPageCanvas } from '../fixtures/contents';

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

test('a client can open an emailed link on a phone, sign and finish', async ({ page, request }, testInfo) => {
  const { envelope, distributeResult } = await apiSeedPendingDocument(request, {
    title: 'Phone signing check',
    recipients: [{ email: 'client@example.test', name: 'Test Client', role: 'SIGNER' }],
  });

  await page.goto(`/sign/${distributeResult.recipients[0].token}`);
  await expect(getPageCanvas(page)).toBeVisible({ timeout: 30_000 });

  await expect(page).toHaveTitle(/Kipnetic/);
  await page.screenshot({ path: testInfo.outputPath('phone-open.png') });

  const field = await prisma.field.findFirstOrThrow({ where: { envelopeId: envelope.id } });
  const box = await getCanvasBox(page);

  await getPageCanvas(page).click({
    position: {
      x: ((Number(field.positionX) + Number(field.width) / 2) / 100) * box.width,
      y: ((Number(field.positionY) + Number(field.height) / 2) / 100) * box.height,
    },
  });

  await page.getByRole('tab', { name: 'Type' }).click();
  await page.getByTestId('signature-pad-type-input').fill('Test Client');
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /^(Next|Sign)$/ })
    .click();

  await expect.poll(async () => (await prisma.field.findFirstOrThrow({ where: { id: field.id } })).inserted).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('phone-signed.png') });

  await page.getByRole('button', { name: 'Complete' }).first().click();
  await page.getByRole('dialog').getByRole('button', { name: 'Sign' }).click();
  await page.waitForURL(/\/complete$/);

  await expect
    .poll(async () => (await prisma.envelope.findFirstOrThrow({ where: { id: envelope.id } })).status, {
      timeout: 30_000,
    })
    .toBe(DocumentStatus.COMPLETED);

  // Signing must not turn into a sales pitch: sign-up is closed to clients.
  await expect(page.getByText('Need to sign documents?')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('phone-complete.png') });
});
