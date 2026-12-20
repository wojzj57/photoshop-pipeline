import type { Raster } from './raster.js'
import { decodeImage, encodeImage } from './codecs.js'
import { applyEdits } from './operations.js'
import type { Edit } from './schema.js'

export type { ImageFormat } from './codecs.js'
export { assertRaster, isRaster, validDimensions, cloneRaster, type Raster } from './raster.js'
export { resizePixels, encodeImage, decodeImage, configureImageCodecs } from './codecs.js'
export {
  pixelsPerMetre,
  densityIssue,
  densityIssues,
  checkPixelResolution,
  type Density,
  type PixelResolution,
  type PixelsPerMetre,
  type PngEncodeOptions,
} from './resolution.js'
export { editSchema } from './schema.js'
export type { Edit } from './schema.js'
export { applyEdits } from './operations.js'

type EncodedFormat = 'png' | 'jpeg' | 'webp'

/** An immutable list of image edits, including edits that can fan out into tiles. */
export class ImagePipeline {
  constructor(
    private readonly input: Raster | Uint8Array,
    private readonly edits: readonly Edit[] = [],
  ) {}

  edit(operation: Edit): ImagePipeline {
    return new ImagePipeline(this.input, [...this.edits, operation])
  }
  crop(options: Extract<Edit, { crop: unknown }>['crop']): ImagePipeline {
    return this.edit({ crop: options })
  }
  resize(options: Extract<Edit, { resize: unknown }>['resize']): ImagePipeline {
    return this.edit({ resize: options })
  }
  canvas(options: Extract<Edit, { canvas: unknown }>['canvas']): ImagePipeline {
    return this.edit({ canvas: options })
  }
  trim(options: Extract<Edit, { trim: unknown }>['trim'] = true): ImagePipeline {
    return this.edit({ trim: options })
  }
  padding(options: Extract<Edit, { padding: unknown }>['padding']): ImagePipeline {
    return this.edit({ padding: options })
  }
  rotate(degrees: 90 | 180 | 270): ImagePipeline {
    return this.edit({ rotate: degrees })
  }
  flip(axis: 'horizontal' | 'vertical'): ImagePipeline {
    return this.edit({ flip: axis })
  }
  background(hex: string): ImagePipeline {
    return this.edit({ background: hex })
  }
  opacity(amount: number): ImagePipeline {
    return this.edit({ opacity: amount })
  }
  split(options: Extract<Edit, { split: unknown }>['split']): ImagePipeline {
    return this.edit({ split: options })
  }

  async raw(): Promise<Raster[]> {
    const input = this.input instanceof Uint8Array ? await decodeImage(this.input) : this.input
    return applyEdits(input, this.edits)
  }

  async encode(format: EncodedFormat, quality?: number): Promise<Uint8Array> {
    const outputs = await this.raw()
    if (outputs.length !== 1)
      throw new Error('Image pipeline has multiple outputs. Use raw() and encodeImage() for each tile.')
    return encodeImage(outputs[0]!, format, quality)
  }

  png(): Promise<Uint8Array> {
    return this.encode('png')
  }
  jpeg(quality?: number): Promise<Uint8Array> {
    return this.encode('jpeg', quality)
  }
  webp(quality?: number): Promise<Uint8Array> {
    return this.encode('webp', quality)
  }
}

export function image(input: Raster | Uint8Array): ImagePipeline {
  return new ImagePipeline(input)
}
