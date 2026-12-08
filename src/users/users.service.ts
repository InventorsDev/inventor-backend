import { faker } from '@faker-js/faker';
import {
  BadRequestException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'crypto';
import { format } from 'date-fns';
import mongoose, { Model, Types } from 'mongoose';
import { CreateUserDto } from 'src/shared/dtos/create-user.dto';
import {
  ApiReq,
  ApplicationStatus,
  EmailFromType,
  RegistrationMethod,
  UserRole,
  UserStatus,
} from 'src/shared/interfaces';
import { User, UserDocument } from 'src/shared/schema';
import {
  InviteToken,
  TokenDocument,
} from 'src/shared/schema/invite-tokens.schema';
import {
  BcryptUtil,
  decrypt,
  getMailTemplate,
  getPaginated,
  getPagingParams,
  passwordMatch,
  sendMail,
  uploadToCloudinary,
} from 'src/shared/utils';
import { UpdateUserDto } from './dto/update-user.dto';
import { UserAddPhotoDto } from './dto/user-add-photo.dto';
import { UserChangePasswordDto } from './dto/user-change-password.dto';
import { UserInviteDto } from './dto/user-invite.dto';

export type LeanUser = User & { _id: mongoose.Types.ObjectId };

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    @Inject(User.name)
    private readonly userModel: Model<UserDocument>,
    @Inject(InviteToken.name)
    private readonly inviteTokenModel: Model<TokenDocument>,
    private readonly configService: ConfigService,
  ) {}

  sendEmailVerificationToken(req: any, userId: string) {
    (this.userModel as any).sendEmailVerificationToken(req, userId);
  }

  // private async verifyUserHandle(handle: string, userId: string) {
  //   verifyHandle(handle);
  //   const user = await this.userModel.findOne(
  //     { userHandle: handle.replace(/@/g, '').toLowerCase().trim() },
  //     { userHandle: 1, _id: 1 },
  //   );
  //
  //   if (
  //     (user !== null || user?.userHandle) &&
  //     user?._id?.toString() !== userId
  //   ) {
  //     throw new BadRequestException('This handle has been taken');
  //   }
  // }

  async findAll(req: ApiReq) {
    const { page, currentLimit, skip, order, dbQuery } = getPagingParams(req);
    const [records, count] = await Promise.all([
      this.userModel
        .find(dbQuery, {}, { lean: true })
        .select('-password')
        .sort({ createdAt: order })
        .allowDiskUse(true)
        .skip(skip)
        .limit(currentLimit),
      this.userModel.countDocuments(dbQuery),
    ] as any);
    return getPaginated<UserDocument>(
      { page, count, limit: currentLimit },
      records,
    );
  }

  async findById(id: string, project: any = {}) {
    const user = await this.userModel
      .findOne({ _id: new Types.ObjectId(id) }, project, { lean: true })
      .select('-password')
      .exec();
    if (!user) {
      throw new NotFoundException(`User with ID ${id} not found`);
    }
    return user;
  }

  async findByEmail(email: string, project: any = {}): Promise<User> {
    const user = await this.userModel
      .findOne({ email, status: UserStatus.ACTIVE }, project, { lean: true })
      .select('-password')
      .exec();
    if (!user) {
      throw new NotFoundException(`User with email ${email} not found`);
    }
    return user;
  }

  async findByEmailWithId(
    email: string,
    project: any = {},
  ): Promise<LeanUser | null> {
    const user = await this.userModel
      .findOne({ email, status: UserStatus.ACTIVE }, project, { lean: true })
      .select('-password')
      .exec();
    return user as LeanUser | null;
  }

  async checkUserExists(email: string) {
    try {
      await this.findByEmail(email);
      return true;
    } catch (err) {
      if (err instanceof NotFoundException) {
        return false;
      }
      throw err;
    }
  }

  async update(userId: string, payload: UpdateUserDto) {
    this.logger.log(`Updating user ${userId}`);

    const user = await this.userModel.findById(userId).select('_id');
    if (!user) {
      throw new NotFoundException('User not Found');
    }

    const updates: Record<string, unknown> = {};

    if (payload.email !== undefined) updates.email = payload.email;
    this.flatten('basicInfo', payload.basic_info, updates);
    this.flatten('professionalInfo', payload.professional_info, updates);
    this.flatten('contactInfo', payload.contact_info, updates);

    if (Object.keys(updates).length === 0) {
      throw new BadRequestException('No valid fields provided for update');
    }

    try {
      const updatedUser = await this.userModel
        .findByIdAndUpdate(userId, { $set: updates }, { new: true, lean: true })
        .select('-password');

      return {
        message: 'User updated successfully',
        data: updatedUser,
      };
    } catch (err) {
      this.logger.error(
        `Failed to update user ${userId}`,
        err instanceof Error ? err.stack : String(err),
      );

      throw new InternalServerErrorException('failed to update user');
    }
  }

  // flatten a nested sub-object into dot-notation paths for a partial $set,

  // create lead application for existing user
  async createTempRegistration(
    email: string,
    leadPosition: string,
  ): Promise<string> {
    const user = await this.findByEmail(email);
    // check the next application time
    const today = new Date();
    if (user.nextApplicationTime > today) {
      throw new BadRequestException(
        `Cannot apply until ${format(user.nextApplicationTime, 'eeee, MMMM do, h:mm a')}`,
      );
    }
    // create next application date
    const futureDate = new Date();
    futureDate.setMonth(futureDate.getMonth() + 3);
    // update the user data that has to do with application
    try {
      await this.userModel.findOneAndUpdate(
        { email: email },
        {
          $set: {
            applicationStatus: ApplicationStatus.PENDING,
            nextApplicationTime: futureDate,
            leadPosition: leadPosition,
          },
        },
      );
    } catch {
      return 'Error updating user';
    }
    await sendMail({
      to: user.email,
      from: EmailFromType.HELLO,
      subject: 'Application Received',
      template: getMailTemplate().leadApplicationReceived,
      templateVariables: {
        firstName: user.basicInfo?.firstName || '',
        position: leadPosition,
      },
    });
    return 'Application sent';
  }

  async addPhoto(userId: string, payload: UserAddPhotoDto): Promise<User> {
    if (!payload.photo?.includes('data:image')) {
      throw new BadRequestException(
        'photo must be a valid base64 data image string',
      );
    }

    const photo = await uploadToCloudinary(payload.photo);
    if (!photo) {
      throw new BadRequestException('Photo upload failed');
    }

    return this.userModel.findOneAndUpdate(
      { _id: new Types.ObjectId(userId) },
      { $set: { photo } },
      {
        new: true,
        lean: true,
      },
    );
  }

  async remove(id: string) {
    const deletedUser = await this.userModel.findByIdAndDelete(id).exec();
    if (!deletedUser) {
      throw new NotFoundException(`User with ID ${id} not found`);
    }
    return deletedUser;
  }

  async findMe(req: ApiReq): Promise<User> {
    const user = await this.userModel
      .findOne({ _id: new Types.ObjectId(req.user._id.toString()) })
      .select('-password')
      .lean()
      .exec();

    if (!user) {
      throw new NotFoundException('User information not found');
    }

    return user;
  }

  async changePassword(
    req: ApiReq,
    userId: string,
    payload: UserChangePasswordDto,
    isAdmin: boolean = false,
  ): Promise<User> {
    const { newPassword, oldPassword, confirmPassword } = payload;

    if (newPassword !== confirmPassword) {
      throw new BadRequestException('Password do not match');
    }

    passwordMatch(newPassword.trim());

    const user = await this.userModel.findById(new Types.ObjectId(userId), {
      password: 1,
      firstName: 1,
      email: 1,
    });

    if (!user)
      throw new BadRequestException(
        'Email supplied cannot be found to effect password change.',
      );

    if (!isAdmin) {
      const isPasswordMatch = await BcryptUtil.verify(
        oldPassword.trim(),
        user.password as string,
      );
      if (!isPasswordMatch) {
        throw new BadRequestException('Invalid old password supplied.');
      }
    }

    const password = await BcryptUtil.generateHash(payload.newPassword.trim());

    if (isAdmin && req.user._id.toString() !== userId) {
      // Trigger email here
    }

    return this.userModel
      .findOneAndUpdate(
        { _id: new Types.ObjectId(userId) },
        { $set: { password } },
        {
          new: true,
          lean: true,
        },
      )
      .select('-password');
  }

  async forgetPassword(email: string) {
    const user = await this.userModel.findOne(
      { email: decodeURIComponent(email.trim()).toLowerCase() },
      {
        _id: 1,
        password: 1,
        email: 1,
      },
    );

    if (!user)
      throw new BadRequestException(
        'Email supplied cannot be found to effect password change.',
      );

    const newPassword = faker.internet.password(5) + '$?wE';
    const password = await BcryptUtil.generateHash(newPassword);

    sendMail({
      to: user.email,
      from: EmailFromType.HELLO,
      subject: 'Password Change',
      template: getMailTemplate().generalPasswordChange,
      templateVariables: {
        firstName: 'test bot',
        password: newPassword,
        email: user.email,
      },
    });
    return this.userModel
      .findOneAndUpdate(
        { _id: user._id },
        { $set: { password } },
        {
          new: true,
          lean: true,
        },
      )
      .select('email');
  }

  async updateStatus(userId: string, status: UserStatus): Promise<User> {
    return this.userModel
      .findByIdAndUpdate(userId, { status }, { new: true })
      .exec();
  }

  async deactivateAccount(userId: string): Promise<User> {
    return this.userModel
      .findByIdAndUpdate(
        userId,
        { status: UserStatus.DEACTIVATED },
        { new: true },
      )
      .exec();
  }

  async requestReactivation(userId: string): Promise<User> {
    return this.userModel
      .findByIdAndUpdate(userId, { status: UserStatus.ACTIVE }, { new: true })
      .exec();
  }

  // find one application by email
  async viewOneApplication(email: string): Promise<UserDocument> {
    const application = await this.userModel.findOne({ email }).exec();
    if (!application) {
      throw new NotFoundException(`Application with email ${email} not found`);
    }
    if (application.applicationStatus == ApplicationStatus.PENDING) {
      return application;
    }
    throw new NotFoundException(`${email} has no pendign application`);
  }

  // view all lead applications
  async viewApplications(): Promise<UserDocument[]> {
    const leadApplications = await this.userModel
      .find(
        { applicationStatus: ApplicationStatus.PENDING },
        'email leadPosition',
      )
      .exec();
    if (!leadApplications) {
      throw new NotFoundException('No application data found!');
    }
    return leadApplications;
  }

  // approve a lead application
  async approveTempApplication(email: string): Promise<string> {
    const userApplication = await this.userModel
      .findOne({
        email: email,
        applicationStatus: ApplicationStatus.PENDING,
      })
      .exec();
    if (!userApplication) {
      throw new NotFoundException(`Application for ${email} not found`);
    }
    const user_details = userApplication.basicInfo;
    if (!user_details) {
      throw new BadRequestException('The user is not fully registered');
    }

    userApplication.role = [UserRole.LEAD];
    userApplication.applicationStatus = ApplicationStatus.APPROVED;
    userApplication.save();
    sendMail({
      to: userApplication.email,
      from: EmailFromType.HELLO,
      subject: 'Lead Application Status',
      template: getMailTemplate().leadApplicationStauts,
      templateVariables: {
        firstName: user_details.firstName || '',
        status: true,
        email: userApplication.email,
      },
    });
    return `${user_details.firstName} has been verified as a lead for ${userApplication.leadPosition}`;
  }

  // invite a new user (lead)
  async inviteLead(
    email: string,
    metadata: Record<string, string> = {},
  ): Promise<{ message: string; id: string }> {
    if (!email || email === '') {
      throw new BadRequestException('lead email not provided');
    }
    const sanitizedEmail = email.trim().toLowerCase();
    const isLeadNomination = Object.keys(metadata).length > 0;
    this.logger.log(`Inviting lead ${sanitizedEmail}`);

    const existing = await this.userModel
      .findOne({ email: sanitizedEmail }, { _id: 1, status: 1 })
      .lean()
      .exec();

    this.logger.debug('user: ', JSON.stringify(existing));
    if (existing && existing.status === UserStatus.PENDING) {
      throw new BadRequestException('user invite already sent');
    } else if (existing) throw new BadRequestException('User already exists');
    // create a user (limited information) with empty embedded profile
    const dummyPassword = await BcryptUtil.generateHash(
      randomBytes(32).toString('hex'),
    );
    const userHandle = await (this.userModel as any).generateUserHandle(
      sanitizedEmail,
    );
    let token: TokenDocument | undefined;
    let newUser: UserDocument;
    try {
      newUser = await this.userModel.create({
        email: sanitizedEmail,
        password: dummyPassword,
        basicInfo: { firstName: '', lastName: '' },
        professionalInfo: { jobTitle: '', company: '', yearsOfExperience: 0 },
        contactInfo: { other: [] },
        role: [isLeadNomination ? UserRole.USER : UserRole.LEAD],
        joinMethod: RegistrationMethod.INVITATION,
        status: UserStatus.PENDING,
        userHandle,
      });

      if (!isLeadNomination) {
        token = await this.generateRandomToken(sanitizedEmail);
      }
    } catch (err) {
      this.logger.error(
        `Failed to register lead ${sanitizedEmail}`,
        err as Error,
      );
      throw new UnprocessableEntityException('failed to register user');
    }

    // send mail to user
    if (!isLeadNomination && token) {
      const invite_link = `${this.configService.get<string>('BASE_URL')}/users/invite/complete-invite?token=${token.token}`;
      await sendMail({
        to: sanitizedEmail,
        from: EmailFromType.HELLO,
        subject: 'INVENTORS COMMUNITY: Lead Invitation',
        template: getMailTemplate().generalLeadRegistration,
        templateVariables: {
          link: invite_link,
        },
      });
    } else {
      await sendMail({
        to: sanitizedEmail,
        from: EmailFromType.HELLO,
        subject: metadata.subject || 'INVENTORS COMMUNITY: Lead Invitation',
        template: getMailTemplate().leadNominationNewUser,
        templateVariables: {
          registrationLink: metadata.registrationLink,
          position: metadata.position,
          school: metadata.school,
          sessionYear: metadata.sessionYear,
          sessionDate: metadata.sessionString,
          declineLink: metadata.declineLink,
        },
      });
    }

    this.logger.log(`Invite sent to ${sanitizedEmail}`);
    return { message: 'invite sent to user', id: newUser._id.toString() };
  }

  // reject a lead application
  async rejectTempApplication(email: string, message: string): Promise<string> {
    const userApplication = await this.viewOneApplication(email);

    userApplication.leadPosition = '';
    userApplication.applicationStatus = ApplicationStatus.REJECTED;

    await userApplication.save();

    await sendMail({
      to: email,
      from: EmailFromType.HELLO,
      subject: 'Lead Application Status',
      template: getMailTemplate().leadApplicationStauts,
      templateVariables: {
        email,
        message: `Thank you for your interest in becoming a lead in the Inventors community. Unfortunately, your application has been declined.\n${message}`,
      },
    });

    return `${email} application has been rejected`;
  }

  async isPendingUser(email: string): Promise<boolean> {
    const normalizedEmail = email.trim().toLowerCase();
    const exists = await this.userModel.exists({
      email: normalizedEmail,
      status: UserStatus.PENDING,
    });
    return Boolean(exists);
  }

  async isUserActive(userId: string): Promise<boolean> {
    if (!Types.ObjectId.isValid(userId)) {
      return false;
    }
    const exists = await this.userModel.exists({
      _id: new Types.ObjectId(userId),
      status: UserStatus.ACTIVE,
    });
    return Boolean(exists);
  }

  async deletePendingUser(email: string): Promise<boolean> {
    const normalizedEmail = email.trim().toLowerCase();
    const result = await this.userModel.deleteOne({
      email: normalizedEmail,
      status: UserStatus.PENDING,
    });
    return result.deletedCount > 0;
  }

  async promoteUserToLead(
    userId: string,
    leadPosition?: string,
  ): Promise<void> {
    if (!Types.ObjectId.isValid(userId)) {
      throw new BadRequestException('Invalid user id');
    }
    const update: Record<string, unknown> = {
      $addToSet: { role: UserRole.LEAD },
    };
    if (leadPosition) {
      update.$set = { leadPosition };
    }
    await this.userModel.findByIdAndUpdate(userId, update).exec();
  }

  async activatePendingUserProfile(
    email: string,
    data: UserInviteDto,
    role: UserRole = UserRole.USER,
  ): Promise<{ userId: string; email: string }> {
    const normalizedEmail = email.trim().toLowerCase();
    const hashedPassword = await BcryptUtil.generateHash(data.password);

    const updateFields: Record<string, unknown> = {
      password: hashedPassword,
      role: [role],
      status: UserStatus.ACTIVE,
      emailVerification: true,
      joinMethod: RegistrationMethod.INVITATION,
      'basicInfo.firstName': data.firstName,
      'basicInfo.lastName': data.lastName,
    };

    if (data.deviceId !== undefined) updateFields.deviceId = data.deviceId;
    if (data.deviceToken !== undefined)
      updateFields.deviceToken = data.deviceToken;
    if (data.photo !== undefined) updateFields.photo = data.photo;
    if (data.gender !== undefined)
      updateFields['basicInfo.gender'] = data.gender;
    if (data.age !== undefined) updateFields['basicInfo.age'] = data.age;
    if (data.jobTitle !== undefined)
      updateFields['professionalInfo.jobTitle'] = data.jobTitle;
    if (data.company !== undefined)
      updateFields['professionalInfo.company'] = data.company;
    if (data.yearsOfExperience !== undefined)
      updateFields['professionalInfo.yearsOfExperience'] =
        data.yearsOfExperience;
    if (data.technologies !== undefined)
      updateFields['professionalInfo.technologies'] = data.technologies;
    if (data.linkedinUrl !== undefined)
      updateFields['contactInfo.linkedInUrl'] = data.linkedinUrl;
    if (data.githubUrl !== undefined)
      updateFields['contactInfo.github'] = data.githubUrl;
    if (data.phone !== undefined)
      updateFields['contactInfo.phone'] = data.phone;

    const updatedUser = await this.userModel
      .findOneAndUpdate(
        { email: normalizedEmail, status: UserStatus.PENDING },
        { $set: updateFields },
        { new: true },
      )
      .select('_id')
      .exec();

    if (!updatedUser) {
      throw new BadRequestException('No pending user found');
    }

    this.logger.log(`Profile completed for ${normalizedEmail}`);
    return { userId: updatedUser._id.toString(), email: normalizedEmail };
  }

  // complete profile link
  async completeProfile(data: UserInviteDto, token: string): Promise<string> {
    const tokenDoc = await this.inviteTokenModel.findOne({ token });

    if (!tokenDoc || tokenDoc.used || tokenDoc.expiresAt < new Date()) {
      throw new BadRequestException('Token is invalid or expired');
    }

    await this.activatePendingUserProfile(tokenDoc.email, data, UserRole.LEAD);
    await this.inviteTokenModel.findByIdAndUpdate(tokenDoc._id, { used: true });

    return 'profile completed successfully';
  }

  async generateRandomToken(email: string, length: number = 32) {
    const token = Buffer.from(randomBytes(length).toString('hex'));
    const inviteToken = new this.inviteTokenModel({
      email,
      token,
      used: false,
      expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24),
    });
    return inviteToken.save();
  }

  // reference routing a new user
  async createUser(req: ApiReq, userData: CreateUserDto) {
    return (this.userModel as any).signUp(req, userData, false);
  }

  // decode invite link
  paraseEncryptedParams(encryptedParams: string): {
    email: string;
    userId: string;
  } {
    const decryptedParams = decrypt(decodeURIComponent(encryptedParams));
    const [userId, email] = decryptedParams
      .split('&')
      .map((param) => param.split('=')[1]);
    return { userId, email };
  }

  // get all leads
  // decided to go the crude way since i couldn't get the function to work without changing it [lean value giving issues]
  async getUsersWithLeadRole(): Promise<User[]> {
    return await this.userModel.find({ role: 'LEAD' }).exec();
  }

  async requestVerification(req: ApiReq, userId: string) {
    const user = await this.userModel.findById(userId);
    if (!user) {
      throw new NotFoundException('User not found');
    }

    const now = new Date();

    if (
      user.nextVerificationRequestDate &&
      now < user.nextVerificationRequestDate
    ) {
      const retryDate = format(user.nextVerificationRequestDate, 'PPPP');
      throw new BadRequestException(
        `You already submitted a request. Try again after ${retryDate}`,
      );
    }

    if (user.applicationStatus === ApplicationStatus.APPROVED) {
      throw new BadRequestException('You are already verified.');
    }

    // Update user state
    user.applicationStatus = ApplicationStatus.PENDING;
    user.nextVerificationRequestDate = new Date(
      Date.now() + 30 * 24 * 60 * 60 * 1000,
    ); // 30 days later (this was initially 3 months)
    await user.save();

    // Send confirmation to user
    await sendMail({
      to: user.email,
      from: EmailFromType.HELLO,
      subject: 'Your Verification Request Has Been Received',
      template: getMailTemplate().userVerificationAcknowledgement,
      templateVariables: {
        firstName: user.basicInfo?.firstName || '',
        nextTryDate: format(user.nextVerificationRequestDate, 'PPPP'),
      },
    });

    return {
      message: 'Verification request sent.',
      nextAllowedRequest: user.nextVerificationRequestDate,
    };
  }

  // so unspecified sub-fields are preserved.
  private flatten(
    prefix: string,
    source: object | undefined,
    target: Record<string, unknown>,
  ) {
    if (!source) return;
    for (const [key, value] of Object.entries(source)) {
      if (value !== undefined) target[`${prefix}.${key}`] = value;
    }
  }

  // service for testing mail
  pingMail() {
    sendMail({
      to: 'snebo54@gmail.com',
      from: EmailFromType.HELLO,
      subject: 'Mail check',
      template: getMailTemplate().generalLeadRegistration,
      templateVariables: {
        firstName: 'test bot',
        position: 'test-position',
      },
    });
    return true;
  }
}
