export function comparisonPanel(page, realtime, reference, width, height) {
  return page.evaluate(
    async ([urls, w, h]) => {
      const images = await Promise.all(
        urls.map(async (data) => {
          const image = new Image();
          image.src = 'data:image/png;base64,' + data;
          await image.decode();
          return image;
        })
      );
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      const pixels = images.map((image) => {
        ctx.drawImage(image, 0, 0);
        return ctx.getImageData(0, 0, w, h).data;
      });
      let absolute = 0;
      let squared = 0;
      const bias = [0, 0, 0];
      for (let i = 0; i < w * h; i++) {
        for (let c = 0; c < 3; c++) {
          const d = pixels[0][4 * i + c] - pixels[1][4 * i + c];
          absolute += Math.abs(d);
          squared += d * d;
          bias[c] += d;
        }
      }
      const halfW = w / 2;
      const halfH = h / 2;
      ctx.font = '15px sans-serif';
      for (const [i, image] of images.entries()) {
        const x = i * halfW;
        ctx.drawImage(image, x, 0, halfW, halfH);
        ctx.drawImage(image, w / 4, h / 4, halfW, halfH, x, halfH, halfW, halfH);
        for (const [y, text] of [
          [0, i ? 'Reference' : 'Realtime'],
          [halfH, 'Native pixels'],
        ]) {
          ctx.fillStyle = 'rgba(12,21,31,.73)';
          ctx.fillRect(x + 10, y + 10, ctx.measureText(text).width + 16, 24);
          ctx.fillStyle = '#fff';
          ctx.fillText(text, x + 18, y + 27);
        }
      }
      return {
        png: canvas.toDataURL().split(',')[1],
        mae: absolute / (3 * w * h),
        rmse: Math.sqrt(squared / (3 * w * h)),
        bias: bias.map((value) => value / (w * h)),
        sourceSize: images.map((image) => [image.width, image.height]),
      };
    },
    [[realtime.toString('base64'), reference.toString('base64')], width, height]
  );
}
