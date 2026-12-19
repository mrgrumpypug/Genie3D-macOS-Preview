use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Serialize;

#[derive(Serialize)]
pub struct ClipboardContent {
    image: Option<String>,
    text: Option<String>,
}

fn encode_image(image: arboard::ImageData<'_>) -> Result<String, String> {
    let width = u32::try_from(image.width).map_err(|_| "Clipboard image too wide")?;
    let height = u32::try_from(image.height).map_err(|_| "Clipboard image too tall")?;
    let mut bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut bytes, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().map_err(|e| e.to_string())?;
        writer.write_image_data(&image.bytes).map_err(|e| e.to_string())?;
    }
    Ok(STANDARD.encode(bytes))
}

// Called only by an explicit Paste action. Keep OS clipboard ownership local;
// the WebView never asks its origin for clipboard-read permission.
#[tauri::command]
pub fn read_native_clipboard() -> Result<ClipboardContent, String> {
    let mut clipboard = arboard::Clipboard::new().map_err(|e| e.to_string())?;
    match clipboard.get_image() {
        Ok(image) => Ok(ClipboardContent { image: Some(encode_image(image)?), text: None }),
        Err(arboard::Error::ContentNotAvailable) => match clipboard.get_text() {
            Ok(text) => Ok(ClipboardContent { image: None, text: Some(text) }),
            Err(arboard::Error::ContentNotAvailable) => Ok(ClipboardContent { image: None, text: None }),
            Err(error) => Err(error.to_string()),
        },
        Err(error) => Err(error.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clipboard_image_round_trips_rgba() {
        let pixels = vec![255, 0, 0, 255, 0, 255, 0, 128];
        let encoded = encode_image(arboard::ImageData {
            width: 2, height: 1, bytes: std::borrow::Cow::Borrowed(&pixels),
        }).unwrap();
        let bytes = STANDARD.decode(encoded).unwrap();
        let mut reader = png::Decoder::new(std::io::Cursor::new(bytes)).read_info().unwrap();
        let mut decoded = vec![0; reader.output_buffer_size()];
        let info = reader.next_frame(&mut decoded).unwrap();
        assert_eq!((info.width, info.height), (2, 1));
        assert_eq!(&decoded[..info.buffer_size()], pixels.as_slice());
    }
}
