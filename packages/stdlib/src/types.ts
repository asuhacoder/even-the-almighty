import type {
  ImageContainerPropertyJson,
  ListContainerPropertyJson,
  MenuContainerPropertyJson,
  TextContainerPropertyJson,
} from '@almighty/sdk-spec';

export interface PageSpec {
  textObject?: TextContainerPropertyJson[];
  listObject?: ListContainerPropertyJson[];
  imageObject?: ImageContainerPropertyJson[];
  menuObject?: MenuContainerPropertyJson;
}

export interface Gray4Image {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

export type ImageStore = ReadonlyMap<number, Gray4Image>;

export interface Screen {
  readonly page: PageSpec;
  readonly images?: ImageStore;
}

export interface SdkCommand {
  readonly method: string;
  readonly args: readonly unknown[];
}
