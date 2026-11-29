# Sitr Blur privacy policy

*Last updated: 2026-11-29*

Sitr Blur is a browser extension that covers people in web videos and images on your own device.

**What the extension handles.** To find people, it reads video frames and images from the page you are viewing and
passes them to models bundled inside the extension. Pixels stay in your browser's memory and are discarded right
after use. For each image the extension keeps, in memory only, the image address and who was found in it (for example
"one woman"), so the same picture is not analysed twice. The page's copy goes when you leave the page, and the shared
engine's copy after two idle minutes. Nothing is written to disk and nothing is sent anywhere.

**Network.** When the page's own copy of an image can't be read (most images from other sites), the extension
downloads that image address again itself. These are addresses the page you are viewing already loads. The request
carries no cookies and no referrer (the image host sees the extension's ID as the request origin), bypasses the browser's disk cache, and is not sent to local-network or private
addresses written as such (a redirect there is dropped once seen, and a public name that points to a private address
is not detected); the image is analysed and discarded in memory. This is why the extension asks for access to all `http` and
`https` sites. It makes no other network requests, and its models and runtime ship inside the extension package.

**Stored settings.** Your choices (who to hide, shape, style, colour, strength, margin, images on or off, sites you turned off) are saved
with `chrome.storage.sync`, which your browser may sync between your own signed-in browsers.

**Selling or sharing.** No data is collected, sold or shared. There are no analytics, ads or tracking.

**Contact.** Questions: https://github.com/haithamassoli/Sitr/issues

---

# سياسة الخصوصية لإضافة Sitr Blur

تخفي إضافة Sitr Blur الأشخاص في فيديوهات وصور الويب على جهازك. تقرأ الإضافة إطارات الفيديو والصور في الصفحة التي تتصفحها
وتمررها إلى نماذج مضمّنة داخلها، وتبقى البكسلات في ذاكرة المتصفح وتُحذف فور استخدامها. تحتفظ الإضافة في الذاكرة فقط بعنوان كل
صورة ومن وُجد فيها، حتى لا تُحلَّل الصورة نفسها مرتين، ولا يُكتب شيء على القرص ولا يُرسل شيء إلى أي مكان. وحين لا يمكن قراءة
نسخة الصفحة من الصورة (أغلب صور المواقع الأخرى) تعيد الإضافة تنزيل عنوان الصورة نفسه الذي تحمّله الصفحة أصلًا، بلا ملفات تعريف
ارتباط (cookies) وبلا مُحيل (referrer) ودون ذاكرة التخزين المؤقت على القرص، ولا ترسل طلبًا إلى عناوين الشبكة المحلية أو
الخاصة المكتوبة صراحةً (وتُهمل نتيجة أي تحويل إليها، ولا يُكشف اسم عام يشير إلى عنوان خاص)؛ ولهذا تطلب الإضافة الوصول إلى كل مواقع http وhttps. لا تجري الإضافة أي اتصال شبكي آخر. تُحفظ اختياراتك (من تريد إخفاءه، والشكل، والنوع، واللون، والدرجة،
والهامش، والمواقع التي أوقفتها) عبر `chrome.storage.sync` الذي قد يزامنها المتصفح بين متصفحاتك المسجّلة بحسابك. لا تُجمع
أي بيانات ولا تُباع ولا تُشارك، ولا توجد تحليلات أو إعلانات أو تتبّع.
