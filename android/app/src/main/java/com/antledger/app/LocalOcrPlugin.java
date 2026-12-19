package com.antledger.app;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Rect;
import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.Text;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.chinese.ChineseTextRecognizerOptions;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

@CapacitorPlugin(name = "LocalOcr")
public class LocalOcrPlugin extends Plugin {

    private TextRecognizer recognizer;

    private synchronized TextRecognizer getRecognizer() {
        if (recognizer == null) {
            recognizer = TextRecognition.getClient(
                new ChineseTextRecognizerOptions.Builder().build()
            );
        }
        return recognizer;
    }

    @Override
    protected void handleOnDestroy() {
        if (recognizer != null) {
            recognizer.close();
            recognizer = null;
        }
        super.handleOnDestroy();
    }

    private static final class LineItem {
        final float centerY;
        final float left;
        final float height;
        final String text;

        LineItem(float centerY, float left, float height, String text) {
            this.centerY = centerY;
            this.left = left;
            this.height = height;
            this.text = text;
        }
    }

    @PluginMethod
    public void recognize(PluginCall call) {
        String rawBase64 = call.getString("base64", "");
        if (rawBase64 == null || rawBase64.trim().isEmpty()) {
            call.reject("缺少图片数据");
            return;
        }

        int commaIdx = rawBase64.indexOf(',');
        String pureBase64 = commaIdx >= 0 ? rawBase64.substring(commaIdx + 1) : rawBase64;

        final Bitmap bitmap;
        try {
            byte[] decoded = Base64.decode(pureBase64, Base64.DEFAULT);
            bitmap = BitmapFactory.decodeByteArray(decoded, 0, decoded.length);
            if (bitmap == null) {
                call.reject("图片解码失败");
                return;
            }
        } catch (Exception e) {
            call.reject("Base64 图片解析失败: " + e.getMessage());
            return;
        }

        InputImage image = InputImage.fromBitmap(bitmap, 0);
        getRecognizer()
            .process(image)
            .addOnSuccessListener(visionText -> {
                List<LineItem> items = new ArrayList<>();
                float sumHeight = 0f;

                for (Text.TextBlock block : visionText.getTextBlocks()) {
                    for (Text.Line line : block.getLines()) {
                        String t = line.getText().trim();
                        if (t.isEmpty()) continue;
                        Rect box = line.getBoundingBox();
                        float cy = box != null ? box.exactCenterY() : items.size() * 30f;
                        float lx = box != null ? box.left : 0f;
                        float h = box != null ? Math.max(12f, box.height()) : 24f;
                        sumHeight += h;
                        items.add(new LineItem(cy, lx, h, t));
                    }
                }

                Collections.sort(items, (a, b) -> {
                    int cmpY = Float.compare(a.centerY, b.centerY);
                    return cmpY != 0 ? cmpY : Float.compare(a.left, b.left);
                });
                float avgH = items.isEmpty() ? 24f : (sumHeight / items.size());
                float yTol = Math.max(16f, avgH * 0.65f);

                List<List<LineItem>> rows = new ArrayList<>();
                for (LineItem it : items) {
                    if (rows.isEmpty()) {
                        List<LineItem> row = new ArrayList<>();
                        row.add(it);
                        rows.add(row);
                    } else {
                        List<LineItem> lastRow = rows.get(rows.size() - 1);
                        if (Math.abs(it.centerY - lastRow.get(0).centerY) <= yTol) {
                            lastRow.add(it);
                        } else {
                            List<LineItem> row = new ArrayList<>();
                            row.add(it);
                            rows.add(row);
                        }
                    }
                }

                StringBuilder full = new StringBuilder();
                JSArray linesArr = new JSArray();
                for (List<LineItem> row : rows) {
                    Collections.sort(row, (a, b) -> Float.compare(a.left, b.left));
                    StringBuilder rowStr = new StringBuilder();
                    for (int i = 0; i < row.size(); i++) {
                        if (i > 0) rowStr.append("  ");
                        rowStr.append(row.get(i).text);
                    }
                    String joined = rowStr.toString();
                    linesArr.put(joined);
                    if (full.length() > 0) full.append('\n');
                    full.append(joined);
                }

                JSObject ret = new JSObject();
                ret.put("text", full.toString());
                ret.put("lines", linesArr);
                call.resolve(ret);
            })
            .addOnFailureListener(e -> call.reject("离线 OCR 识别失败: " + e.getMessage()))
            .addOnCompleteListener(task -> {
                if (!bitmap.isRecycled()) {
                    bitmap.recycle();
                }
            });
    }
}
